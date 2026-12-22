import streamDeck, { action, DidReceiveSettingsEvent, SingletonAction, WillAppearEvent, WillDisappearEvent, KeyAction, DialAction, KeyDownEvent, KeyUpEvent } from "@elgato/streamdeck";
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { departureOrder, nextDepartures, parseTrips, quietUntil, type Trip } from "../schedule";

type BusSettings = {
	stopCode?: string;
	stopCode2?: string;
	stopCode3?: string;
	stopCode4?: string;
	stopCode5?: string;
	lineFilters?: string;
	dummyData?: boolean;
	lineConfigs?: string;
	busColor1?: string;
	busColor2?: string;
};

interface BusData {
	lineId: string;
	etaMinutes: string | null;
	destination: string;
	routeCode: string;
	scheduledTerminalDepartures: string[];
}

interface RouteInfo {
	lineId: string;
	lineCode: string;
	routeDescr: string;
	lineDescr: string;
}

interface StopLineInfo {
	lineId: string;
	lineCode: string;
	routeDescr: string;
	lineDescr: string;
	routeCode: string;
}

@action({ UUID: "com.miketsakgr.oasa-bus.arrival" })
export class BusArrival extends SingletonAction<BusSettings> {
	private intervals: Map<string, NodeJS.Timeout> = new Map();
	private keyDownTimes: Map<string, number> = new Map();
	private lastData: Map<string, BusData[]> = new Map();
	private currentPage: Map<string, number> = new Map();
	private isAnimating: Map<string, boolean> = new Map();
	private lastFetchTime: Map<string, number> = new Map();
	private activeStopIndex: Map<string, number> = new Map();
	private lastTapTime: Map<string, number> = new Map();
	private holdAnimationInterval: Map<string, NodeJS.Timeout> = new Map();
	private hasHardRefreshed: Map<string, boolean> = new Map();
	private hasDoubleTapped: Map<string, boolean> = new Map();
	private singleTapTimeout: Map<string, NodeJS.Timeout> = new Map();
	private loadingAnimationInterval: Map<string, NodeJS.Timeout> = new Map();
	private loadingDelayTimeout: Map<string, NodeJS.Timeout> = new Map();
	private stopRoutesCache: Map<string, { timestamp: number; routes: Map<string, RouteInfo>; lines: StopLineInfo[] }> = new Map();
	private scheduleCache: Map<string, { timestamp: number; day: string; trips: Promise<Trip[]> }> = new Map();
	/** Set while no bus is due for a long time; background polling pauses until then. */
	private quiet: Map<string, { until: number; next: string }> = new Map();
	/** Latest fetch per action, so a slow response for a previous stop can't overwrite a newer one. */
	private latestFetch: Map<string, number> = new Map();
	private fetchCounter = 0;
	/** Consecutive failed fetches per action. */
	private failures: Map<string, number> = new Map();
	/** Actions whose background refresh is taking a while. */
	private slowRefresh: Set<string> = new Set();

	private getActiveStopCode(settings: BusSettings, index: number): string | undefined {
		const stops = [settings.stopCode, settings.stopCode2, settings.stopCode3, settings.stopCode4, settings.stopCode5];
		return stops[index];
	}

	override async onWillAppear(ev: WillAppearEvent<BusSettings>): Promise<void> {
		let settings = ev.payload.settings;
		if (!settings.stopCode) {
			settings = { ...settings, stopCode: "070106" };
			await ev.action.setSettings(settings);
		}
		this.currentPage.set(ev.action.id, 0);
		this.activeStopIndex.set(ev.action.id, 0);
		this.startPolling(ev.action.id, ev.action, settings);
		await this.fetchAndUpdate(ev.action, settings, true);
	}

	override onWillDisappear(ev: WillDisappearEvent<BusSettings>): void | Promise<void> {
		this.stopPolling(ev.action.id);
		this.keyDownTimes.delete(ev.action.id);
		this.lastData.delete(ev.action.id);
		this.currentPage.delete(ev.action.id);
		this.isAnimating.delete(ev.action.id);
		this.lastFetchTime.delete(ev.action.id);
		this.activeStopIndex.delete(ev.action.id);
		this.lastTapTime.delete(ev.action.id);
		this.quiet.delete(ev.action.id);
		this.latestFetch.delete(ev.action.id);
		this.failures.delete(ev.action.id);
		const holdInterval = this.holdAnimationInterval.get(ev.action.id);
		if (holdInterval) {
			clearInterval(holdInterval);
			this.holdAnimationInterval.delete(ev.action.id);
		}
		this.hasHardRefreshed.delete(ev.action.id);
		this.hasDoubleTapped.delete(ev.action.id);
		const pendingTap = this.singleTapTimeout.get(ev.action.id);
		if (pendingTap) {
			clearTimeout(pendingTap);
			this.singleTapTimeout.delete(ev.action.id);
		}
		this.stopLoadingAnimation(ev.action.id);
	}

	override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<BusSettings>): Promise<void> {
		this.stopPolling(ev.action.id);
		const settings = ev.payload.settings;
		this.lastData.delete(ev.action.id); // May be for another stop or filter
		if (settings.stopCode) {
			this.startPolling(ev.action.id, ev.action, settings);
			await this.fetchAndUpdate(ev.action, settings, true);
		} else {
			if (ev.action.isKey()) {
				await ev.action.setTitle("Set\nStop");
			}
		}
	}

	override async onKeyDown(ev: KeyDownEvent<BusSettings>): Promise<void> {
		const now = Date.now();
		this.keyDownTimes.set(ev.action.id, now);
		
		const settings = ev.payload.settings;
		if (!settings.stopCode) return;
		if (this.isAnimating.get(ev.action.id)) return; // Ignore input while animating

		// Check if a single tap is currently pending (waiting for disambiguation)
		const pendingTap = this.singleTapTimeout.get(ev.action.id);
		if (pendingTap) {
			// A second tap occurred before the 250ms window expired!
			clearTimeout(pendingTap);
			this.singleTapTimeout.delete(ev.action.id);
			
			this.hasDoubleTapped.set(ev.action.id, true);
			
			// Handle Double Tap: Cycle to next configured stop
			let currentIndex = this.activeStopIndex.get(ev.action.id) || 0;
			let stops = [settings.stopCode, settings.stopCode2, settings.stopCode3, settings.stopCode4, settings.stopCode5];
			
			if (settings.dummyData) {
				// Inject fake stops so double-tap testing works even if no secondary stops are set
				stops = ["DUMMY1", "DUMMY2", "DUMMY3", undefined, undefined];
			}
			
			// Find next configured stop
			let nextIndex = (currentIndex + 1) % 5;
			while (nextIndex !== currentIndex && (!stops[nextIndex] || stops[nextIndex]!.trim() === "")) {
				nextIndex = (nextIndex + 1) % 5;
			}
			
			if (nextIndex !== currentIndex && stops[nextIndex] && stops[nextIndex]!.trim() !== "") {
				this.activeStopIndex.set(ev.action.id, nextIndex);
				this.lastData.delete(ev.action.id); // Belongs to the previous stop
				this.currentPage.set(ev.action.id, 0);
				
				if (ev.action.isKey()) {
					// Briefly show which stop we switched to before fetching
					await ev.action.setTitle(`Stop\n${nextIndex + 1}`);
				}
				
				this.startPolling(ev.action.id, ev.action, settings);
				await this.fetchAndUpdate(ev.action, settings, true);
				return;
			}
		}

		this.hasDoubleTapped.set(ev.action.id, false);
		this.hasHardRefreshed.set(ev.action.id, false);

		// Start hold animation for Hard Refresh
		const holdInterval = setInterval(async () => {
			const elapsed = Date.now() - now;
			if (elapsed >= 5000) {
				clearInterval(holdInterval);
				this.holdAnimationInterval.delete(ev.action.id);
				this.hasHardRefreshed.set(ev.action.id, true);
				
				// Hard refresh triggered
				this.currentPage.set(ev.action.id, 0);
				
				if (ev.action.isKey()) {
					await ev.action.setTitle("Refreshed!");
					setTimeout(() => ev.action.setTitle(""), 2000);
				}
				
				this.startPolling(ev.action.id, ev.action, settings);
				await this.fetchAndUpdate(ev.action, settings, true);
				return;
			}
			
			// Draw progress animation frame
			if (ev.action.isKey()) {
				const progress = elapsed / 5000;
				const currentData = this.lastData.get(ev.action.id) || [];
				let baseSvg = this.generateLedSVG(currentData, this.currentPage.get(ev.action.id) || 0, this.currentPage.get(ev.action.id) || 0, 0, settings.lineConfigs, settings.busColor1, settings.busColor2, ev.action.id);
				
				// Inject animation overlay
				const overlay = `
					<rect x="0" y="0" width="144" height="144" fill="#020617" opacity="0.85" />
					<circle cx="72" cy="72" r="${progress * 110}" fill="#10B981" />
					<text x="72" y="68" font-family="Inter, Roboto, sans-serif" font-size="14" font-weight="900" fill="#FFFFFF" text-anchor="middle">Hold 5s</text>
					<text x="72" y="86" font-family="Inter, Roboto, sans-serif" font-size="12" font-weight="900" fill="#FFFFFF" text-anchor="middle">to refresh</text>
				`;
				const animSvg = baseSvg.replace("</svg>", overlay + "</svg>");
				await ev.action.setImage(`data:image/svg+xml;charset=utf8,${encodeURIComponent(animSvg)}`);
			}
		}, 100);
		this.holdAnimationInterval.set(ev.action.id, holdInterval);
	}

	override async onKeyUp(ev: KeyUpEvent<BusSettings>): Promise<void> {
		this.keyDownTimes.delete(ev.action.id);

		const holdInterval = this.holdAnimationInterval.get(ev.action.id);
		if (holdInterval) {
			clearInterval(holdInterval);
			this.holdAnimationInterval.delete(ev.action.id);
		}

		const hardRefreshed = this.hasHardRefreshed.get(ev.action.id) || false;
		const doubleTapped = this.hasDoubleTapped.get(ev.action.id) || false;
		
		const settings = ev.payload.settings;
		const data = this.lastData.get(ev.action.id) || [];

		if (!hardRefreshed && !doubleTapped) {
			// Redraw normal state immediately to clear any potential hold-animation overlay frame
			const page = this.currentPage.get(ev.action.id) || 0;
			const svg = this.generateLedSVG(data, page, page, 0, settings.lineConfigs, settings.busColor1, settings.busColor2, ev.action.id);
			if (ev.action.isKey()) {
				// Fire-and-forget for snappiness
				ev.action.setImage(`data:image/svg+xml;charset=utf8,${encodeURIComponent(svg)}`).catch(console.error);
			}

			// Defer the single tap (pagination) to ensure a double tap doesn't follow
			const timeout = setTimeout(async () => {
				this.singleTapTimeout.delete(ev.action.id);
				
				// It's a genuine single tap! Paginate.
				if (data.length > 1) {
					let currentPage = this.currentPage.get(ev.action.id) || 0;
					const totalPages = Math.ceil((data.length + 1) / 2);
					let newPage = (currentPage + 1) % totalPages;
					
					if (ev.action.isKey()) {
						await this.animateScroll(ev.action, data, currentPage, newPage, settings);
					}
					this.currentPage.set(ev.action.id, newPage);
				}
			}, 250);
			this.singleTapTimeout.set(ev.action.id, timeout);
			
		} else if (hardRefreshed) {
			// If we hard refreshed, just clear the overlay
			const page = this.currentPage.get(ev.action.id) || 0;
			const svg = this.generateLedSVG(data, page, page, 0, settings.lineConfigs, settings.busColor1, settings.busColor2, ev.action.id);
			if (ev.action.isKey()) {
				await ev.action.setImage(`data:image/svg+xml;charset=utf8,${encodeURIComponent(svg)}`);
			}
		}
	}

	private async animateScroll(action: KeyAction<BusSettings>, data: BusData[], oldPage: number, newPage: number, settings: BusSettings) {
		this.isAnimating.set(action.id, true);
		
		const frames = 12;
		const totalScrollDistance = 144;
		
		// Ease-out function for smooth scrolling
		const easeOutQuad = (t: number) => t * (2 - t);

		for (let i = 1; i <= frames; i++) {
			const progress = i / frames;
			const currentScroll = easeOutQuad(progress) * totalScrollDistance;
			
			const svg = this.generateLedSVG(data, oldPage, newPage, currentScroll, settings.lineConfigs, settings.busColor1, settings.busColor2, action.id);
			await action.setImage(`data:image/svg+xml;charset=utf8,${encodeURIComponent(svg)}`);
			
			// wait ~25ms per frame
			await new Promise(r => setTimeout(r, 25));
		}

		this.isAnimating.set(action.id, false);
	}

	private startPolling(actionId: string, actionObj: KeyAction<BusSettings> | DialAction<BusSettings>, settings: BusSettings) {
		this.stopPolling(actionId);
		// The interval keeps ticking during quiet hours instead of using one long timer, so it survives PC sleep
		const interval = setInterval(() => {
			if (Date.now() < (this.quiet.get(actionId)?.until ?? 0)) return;
			this.fetchAndUpdate(actionObj, settings, false);
		}, 90000); // 90-second (1:30 min) polling
		this.intervals.set(actionId, interval);
	}

	private stopPolling(actionId: string) {
		const interval = this.intervals.get(actionId);
		if (interval) {
			clearInterval(interval);
			this.intervals.delete(actionId);
		}
	}

	private startLoadingAnimation(actionObj: KeyAction<BusSettings> | DialAction<BusSettings>) {
		if (!actionObj.isKey()) return;
		this.stopLoadingAnimation(actionObj.id);

		let frame = 0;
		const initialSvg = this.generateLoadingSVG(0, 0.6);
		actionObj.setImage(`data:image/svg+xml;charset=utf8,${encodeURIComponent(initialSvg)}`).catch(() => {});

		const loadingInterval = setInterval(async () => {
			frame++;
			const rotation = (frame * 18) % 360;
			const pulse = 0.2 + (Math.sin(frame * 0.25) + 1) * 0.2;
			const loadingSvg = this.generateLoadingSVG(rotation, pulse);
			await actionObj.setImage(`data:image/svg+xml;charset=utf8,${encodeURIComponent(loadingSvg)}`).catch(() => {});
		}, 100); // ~10fps
		this.loadingAnimationInterval.set(actionObj.id, loadingInterval);
	}

	private stopLoadingAnimation(actionId: string) {
		this.slowRefresh.delete(actionId);
		const timer = this.loadingDelayTimeout.get(actionId);
		if (timer) {
			clearTimeout(timer);
			this.loadingDelayTimeout.delete(actionId);
		}
		const interval = this.loadingAnimationInterval.get(actionId);
		if (interval) {
			clearInterval(interval);
			this.loadingAnimationInterval.delete(actionId);
		}
	}

	private async fetchAndUpdate(actionObj: KeyAction<BusSettings> | DialAction<BusSettings>, settings: BusSettings, isExplicit: boolean = false) {
		const fetchId = ++this.fetchCounter;
		this.latestFetch.set(actionObj.id, fetchId);
		this.quiet.delete(actionObj.id);
		let quiet: { until: number; next: string } | null = null;

		const existingData = this.lastData.get(actionObj.id);
		const hasData = existingData !== undefined && existingData.length > 0;

		if (!hasData || isExplicit) {
			// Initial load or user action: show loading indicator immediately
			this.startLoadingAnimation(actionObj);
		} else {
			// Background polling: keep previous display and only mark it as updating if API hangs (>2000ms)
			const timer = setTimeout(() => {
				this.slowRefresh.add(actionObj.id);
				if (!actionObj.isKey() || this.isAnimating.get(actionObj.id)) return;
				const page = this.currentPage.get(actionObj.id) || 0;
				const svg = this.generateLedSVG(existingData, page, page, 0, settings.lineConfigs, settings.busColor1, settings.busColor2, actionObj.id);
				actionObj.setImage(`data:image/svg+xml;charset=utf8,${encodeURIComponent(svg)}`).catch(() => {});
			}, 2000);
			this.loadingDelayTimeout.set(actionObj.id, timer);
		}

		let data: BusData[] = [];
		let hasError = false;
		let errorMessage = "";

		if (settings.dummyData) {
			const activeIndex = this.activeStopIndex.get(actionObj.id) || 0;
			if (activeIndex === 0) {
				data = [
					{ lineId: "856", etaMinutes: "5", destination: "ΠΡΟΣ ΑΙΓΑΛΕΩ", routeCode: "1234", scheduledTerminalDepartures: ["21:10", "21:40"] },
					{ lineId: "A15", etaMinutes: null, destination: "ΠΡΟΣ ΣΤΑΘ.ΛΑΡΙΣΗΣ", routeCode: "5678", scheduledTerminalDepartures: ["21:15", "21:45", "22:15"] },
					{ lineId: "815", etaMinutes: "25", destination: "ΠΡΟΣ ΓΟΥΔΗ", routeCode: "9012", scheduledTerminalDepartures: ["21:45", "22:30"] }
				];
			} else if (activeIndex === 1) {
				data = [
					{ lineId: "040", etaMinutes: null, destination: "ΠΕΙΡΑΙΑΣ - ΣΥΝΤΑΓΜΑ", routeCode: "111", scheduledTerminalDepartures: ["05:00", "05:20"] },
					{ lineId: "049", etaMinutes: null, destination: "ΠΕΙΡΑΙΑΣ - ΟΜΟΝΟΙΑ", routeCode: "222", scheduledTerminalDepartures: ["05:30", "06:00"] }
				];
				quiet = { until: Date.now() + 60 * 60 * 1000, next: "05:00" }; // Preview of quiet hours
			} else {
				data = [
					{ lineId: "X95", etaMinutes: "15", destination: "ΣΥΝΤΑΓΜΑ - ΑΕΡΟΔΡΟΜΙΟ", routeCode: "333", scheduledTerminalDepartures: ["02:10", "02:50"] }
				];
			}
		} else {
			const filters = (settings.lineFilters || "").split(',').map(s => s.trim()).filter(s => s.length > 0);
			try {
				const activeIndex = this.activeStopIndex.get(actionObj.id) || 0;
				const currentStopCode = this.getActiveStopCode(settings, activeIndex) || settings.stopCode;
				
				if (!currentStopCode) {
					hasError = true;
					errorMessage = "Ορίστε κωδικό στάσης";
				} else {
					// 1. Get routes mapping for stop (cached)
					const { routes: routesMap, lines: stopLines } = await this.getStopRoutes(currentStopCode);

					// 2. Fetch live arrivals
					const res = await fetch(`https://telematics.oasa.gr/api/?act=getStopArrivals&p1=${currentStopCode}`, { signal: AbortSignal.timeout(25000) });
					
					if (!res.ok) {
						hasError = true;
						errorMessage = `HTTP Σφάλμα: ${res.status}`;
						const errText = await res.text().catch(() => 'N/A');
						streamDeck.logger.error(`API Error: HTTP ${res.status} for stop ${currentStopCode}. Body: ${errText}`);
						console.error(`API Error: HTTP ${res.status} for stop ${currentStopCode}. Body: ${errText}`);
					} else {
						const rawArrivalsText = await res.text();
						let rawArrivals: any = undefined;
						try {
							rawArrivals = JSON.parse(rawArrivalsText); // null when no buses are due
						} catch (e) {
							// Non-JSON or empty response
						}

						const arrivals = Array.isArray(rawArrivals) ? rawArrivals : [];
						const processedLineIds = new Set<string>();

						// Process live arrivals first
						for (const arr of arrivals) {
							const routeInfo = routesMap.get(arr.route_code);
							const lineId = routeInfo?.lineId || arr.line_id || "BUS";

							if (filters.length > 0 && !filters.includes(lineId)) continue;
							if (processedLineIds.has(lineId)) continue;
							processedLineIds.add(lineId);

							const liveEta = String(arr.btime2 ?? "").trim() || null; // The API sends numbers or strings
							const dest = routeInfo?.routeDescr ? ("ΠΡΟΣ " + routeInfo.routeDescr) : ("ΠΡΟΣ " + (arr.dest_nme || "ΤΕΡΜΑ"));
							const lineCode = routeInfo?.lineCode || "";

							let terminalDepartures: string[] = [];
							if (lineCode) {
								terminalDepartures = await this.getNextDepartures(lineCode);
							}

							data.push({
								lineId,
								etaMinutes: liveEta,
								destination: dest,
								routeCode: arr.route_code,
								scheduledTerminalDepartures: terminalDepartures
							});
						}

						const hasLiveBus = data.length > 0;

						// If user filtered lines or if we have stop lines without live arrivals, add them as scheduled fallback
						const linesToAdd = filters.length > 0
							? stopLines.filter(l => filters.includes(l.lineId) && !processedLineIds.has(l.lineId))
							: stopLines.filter(l => !processedLineIds.has(l.lineId)).slice(0, Math.max(0, 6 - data.length));

						for (const sl of linesToAdd) {
							processedLineIds.add(sl.lineId);
							let terminalDepartures: string[] = [];
							if (sl.lineCode) {
								terminalDepartures = await this.getNextDepartures(sl.lineCode);
							}
							data.push({
								lineId: sl.lineId,
								etaMinutes: null,
								destination: "ΠΡΟΣ " + (sl.routeDescr || "ΤΕΡΜΑ"),
								routeCode: sl.routeCode,
								scheduledTerminalDepartures: terminalDepartures
							});
						}

						// Sort data: Live first, then Scheduled, then by time
						const now = new Date();
						data.sort((a, b) => {
							const aIsLive = a.etaMinutes !== null;
							const bIsLive = b.etaMinutes !== null;

							if (aIsLive && !bIsLive) return -1;
							if (!aIsLive && bIsLive) return 1;

							if (aIsLive && bIsLive) {
								return parseInt(a.etaMinutes!) - parseInt(b.etaMinutes!);
							} else {
								const aDep = departureOrder(a.scheduledTerminalDepartures[0], now);
								const bDep = departureOrder(b.scheduledTerminalDepartures[0], now);
								return aDep === bDep ? 0 : aDep - bDep;
							}
						});

						// Only pause polling on a valid "no buses" answer
						if (!hasLiveBus && (rawArrivals === null || Array.isArray(rawArrivals))) {
							quiet = await this.findQuietPeriod(routesMap, filters);
						}
					}
				}
			} catch (err: any) {
				streamDeck.logger.error("API Error during fetchAndUpdate:", err);
				console.error("API Error during fetchAndUpdate:", err);
				hasError = true;
				if (err.name === 'TimeoutError' || err.name === 'AbortError') {
					errorMessage = "Timeout: Ο OASA δεν απαντά";
				} else {
					errorMessage = "Εκτός λειτουργίας (OASA Down)";
				}
			}
		}
		
		// Superseded by a newer fetch, or the key is gone
		if (this.latestFetch.get(actionObj.id) !== fetchId) return;

		if (quiet) {
			this.quiet.set(actionObj.id, quiet);
			streamDeck.logger.info(`No buses until ${quiet.next}, polling paused until ${new Date(quiet.until).toLocaleTimeString()}`);
		}
		if (hasError) {
			const failures = (this.failures.get(actionObj.id) || 0) + 1;
			this.failures.set(actionObj.id, failures);
			// Ride out a couple of failures on the last good data (marked STALE) before showing an error
			const previous = this.lastData.get(actionObj.id) || [];
			hasError = failures >= 3 || previous.length === 0;
			data = hasError ? [] : previous;
		} else {
			this.failures.delete(actionObj.id);
			if (data.length > 0) this.lastFetchTime.set(actionObj.id, Date.now());
			// Mock stop 3 previews the stale look
			if (settings.dummyData && this.activeStopIndex.get(actionObj.id) === 2) this.failures.set(actionObj.id, 1);
		}
		this.lastData.set(actionObj.id, data);
		const page = this.currentPage.get(actionObj.id) || 0;
		
		if (actionObj.isKey()) {
			this.stopLoadingAnimation(actionObj.id);

			await actionObj.setTitle(""); 
			if (hasError) {
				const svg = this.generateErrorSVG(errorMessage);
				await actionObj.setImage(`data:image/svg+xml;charset=utf8,${encodeURIComponent(svg)}`);
			} else {
				const svg = this.generateLedSVG(data, page, page, 0, settings.lineConfigs, settings.busColor1, settings.busColor2, actionObj.id);
				await actionObj.setImage(`data:image/svg+xml;charset=utf8,${encodeURIComponent(svg)}`);
			}
		}
	}

	private async getStopRoutes(stopCode: string): Promise<{ routes: Map<string, RouteInfo>; lines: StopLineInfo[] }> {
		const cached = this.stopRoutesCache.get(stopCode);
		if (cached && (Date.now() - cached.timestamp < 30 * 60 * 1000)) {
			return { routes: cached.routes, lines: cached.lines };
		}

		const routes = new Map<string, RouteInfo>();
		const lines: StopLineInfo[] = [];

		try {
			const res = await fetch(`https://telematics.oasa.gr/api/?act=webRoutesForStop&p1=${stopCode}`, { signal: AbortSignal.timeout(25000) });
			if (res.ok) {
				const data = await res.json() as any;
				if (Array.isArray(data)) {
					const seenLines = new Set<string>();
					for (const r of data) {
						if (!routes.has(r.RouteCode)) {
							routes.set(r.RouteCode, {
								lineId: r.LineID,
								lineCode: r.LineCode,
								routeDescr: r.RouteDescr,
								lineDescr: r.LineDescr
							});
						}
						if (!seenLines.has(r.LineID)) {
							seenLines.add(r.LineID);
							lines.push({
								lineId: r.LineID,
								lineCode: r.LineCode,
								routeDescr: r.RouteDescr,
								lineDescr: r.LineDescr,
								routeCode: r.RouteCode
							});
						}
					}
				}
			}
		} catch (err) {
			streamDeck.logger.warn("Failed to fetch stop routes:", err);
			console.warn("Failed to fetch stop routes:", err);
		}

		const result = { timestamp: Date.now(), routes, lines };
		if (lines.length > 0) this.stopRoutesCache.set(stopCode, result); // Don't cache failures
		return { routes, lines };
	}

	/** Daily timetable for a line, cached for an hour and shared by all keys. Rejects if it can't be fetched. */
	private getTrips(lineCode: string): Promise<Trip[]> {
		const day = new Date().toDateString();
		const cached = this.scheduleCache.get(lineCode);
		if (cached && cached.day === day && Date.now() - cached.timestamp < 60 * 60 * 1000) return cached.trips;

		const trips = (async () => {
			const res = await fetch(`https://telematics.oasa.gr/api/?act=getDailySchedule&line_code=${lineCode}`, { signal: AbortSignal.timeout(25000) });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			return parseTrips(await res.json());
		})();
		const entry = { timestamp: Date.now(), day, trips };
		this.scheduleCache.set(lineCode, entry);
		trips.catch(() => {
			// Don't cache failures
			if (this.scheduleCache.get(lineCode) === entry) this.scheduleCache.delete(lineCode);
		});
		return trips;
	}

	private async getNextDepartures(lineCode: string): Promise<string[]> {
		try {
			return nextDepartures(await this.getTrips(lineCode), new Date());
		} catch (e) {
			streamDeck.logger.warn("Failed to fetch schedules:", e);
			console.warn("Failed to fetch schedules:", e);
			return [];
		}
	}

	/** Checks every line at the stop, including ones not displayed. Any missing timetable means keep polling. */
	private async findQuietPeriod(routes: Map<string, RouteInfo>, filters: string[]) {
		const relevant = [...routes.values()].filter(r => filters.length === 0 || filters.includes(r.lineId));
		const lineCodes = [...new Set(relevant.map(r => r.lineCode))];
		try {
			const trips = await Promise.all(lineCodes.map(c => this.getTrips(c)));
			return quietUntil(trips.flat(), new Date());
		} catch {
			return null;
		}
	}

	private generateLoadingSVG(rotation: number = 0, pulse: number = 0.6): string {
		const W = 144, H = 144;
		let svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">`;
		svg += `<rect width="${W}" height="${H}" fill="#000000" />`;

		// Outer subtle ring
		svg += `<circle cx="72" cy="66" r="28" fill="none" stroke="#111827" stroke-width="2" />`;
		// Animated arc spinner
		svg += `
			<circle cx="72" cy="66" r="28" fill="none" stroke="#00E5FF" stroke-width="2.5" stroke-dasharray="30 146" stroke-linecap="round" transform="rotate(${rotation} 72 66)">
			</circle>
		`;
		// Pulsing inner dot
		svg += `
			<circle cx="72" cy="66" r="3" fill="#00E5FF" opacity="${pulse}">
			</circle>
		`;
		// Label
		svg += `<text x="72" y="116" font-family="Inter,Roboto,sans-serif" font-size="12" font-weight="700" fill="#9CA3AF" text-anchor="middle" letter-spacing="2">LOADING</text>`;

		svg += `</svg>`;
		return svg;
	}

	private generateErrorSVG(errorMessage: string): string {
		const W = 144, H = 144;
		let svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">`;
		svg += `<rect width="${W}" height="${H}" fill="#000000" />`;

		svg += `<g transform="translate(0,-16)">`;
		// Error glow circle
		svg += `<circle cx="72" cy="54" r="28" fill="#450a0a" opacity="0.35" />`;
		// Warning icon — outlined triangle
		svg += `
			<path d="M72 32 L48 78 L96 78 Z" fill="none" stroke="#EF4444" stroke-width="2" stroke-linejoin="round" opacity="0.7" />
			<path d="M72 36 L52 74 L92 74 Z" fill="#0C0406" />
			<line x1="72" y1="50" x2="72" y2="63" stroke="#EF4444" stroke-width="3" stroke-linecap="round" />
			<circle cx="72" cy="69" r="2" fill="#EF4444" />
		`;

		svg += `</g>`;

		// Error title
		svg += `<text x="72" y="82" font-family="Inter,Roboto,sans-serif" font-size="13" font-weight="800" fill="#F87171" text-anchor="middle">ΣΦΑΛΜΑ OASA</text>`;

		// Error details (word-wrapped)
		const words = errorMessage.split(' ');
		const half = Math.ceil(words.length / 2);
		const line1 = words.slice(0, half).join(' ');
		const line2 = words.slice(half).join(' ');
		if (line2.length > 0) {
			svg += `<text x="72" y="99" font-family="Inter,Roboto,sans-serif" font-size="11" font-weight="500" fill="#D1D5DB" text-anchor="middle">${line1}</text>`;
			svg += `<text x="72" y="112" font-family="Inter,Roboto,sans-serif" font-size="11" font-weight="500" fill="#D1D5DB" text-anchor="middle">${line2}</text>`;
		} else {
			svg += `<text x="72" y="99" font-family="Inter,Roboto,sans-serif" font-size="11" font-weight="500" fill="#D1D5DB" text-anchor="middle">${line1}</text>`;
		}

		// Pulsing retry hint
		svg += `
			<text x="72" y="134" font-family="Inter,Roboto,sans-serif" font-size="10" font-weight="600" fill="#9CA3AF" text-anchor="middle">
				HOLD 5s TO RETRY
				<animate attributeName="opacity" values="1;0.3;1" dur="2.5s" repeatCount="indefinite" />
			</text>
		`;

		svg += `</svg>`;
		return svg;
	}

	private generateLedSVG(allLines: BusData[], page1: number, page2: number, offsetY: number, rawConfigs?: string, busColor1?: string, busColor2?: string, actionId?: string): string {
		const W = 144, H = 144;
		const panelHeight = 56;

		let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">`;

		// ═══════════════════════════════════════════════════════
		// DEFS — Gradients, filters, and reusable elements
		// ═══════════════════════════════════════════════════════
		svg += `
		<defs>
			<linearGradient id="cardBg" x1="0%" y1="0%" x2="0%" y2="100%">
				<stop offset="0%" stop-color="#111827" />
				<stop offset="100%" stop-color="#0A0F18" />
			</linearGradient>
			<linearGradient id="schedBox" x1="0%" y1="0%" x2="0%" y2="100%">
				<stop offset="0%" stop-color="#0F1520" />
				<stop offset="100%" stop-color="#080D14" />
			</linearGradient>
			<linearGradient id="sepFade" x1="0%" y1="0%" x2="100%" y2="0%">
				<stop offset="0%" stop-color="#000000" />
				<stop offset="25%" stop-color="#1F2937" />
				<stop offset="75%" stop-color="#1F2937" />
				<stop offset="100%" stop-color="#000000" />
			</linearGradient>
		</defs>
		`;

		// Background — true OLED black with a hair of cold blue
		svg += `<rect width="${W}" height="${H}" fill="#000000" />`;

		// ═══════════════════════════════════════════════════════
		// EMPTY STATE
		// ═══════════════════════════════════════════════════════
		if (allLines.length === 0) {
			svg += `
				<text x="72" y="64" font-family="Inter,Roboto,sans-serif" font-size="12" font-weight="800" fill="#9CA3AF" text-anchor="middle" letter-spacing="2">NO DATA</text>
				<circle cx="72" cy="84" r="3" fill="none" stroke="#1F2937" stroke-width="1.5">
					<animate attributeName="r" values="3;7;3" dur="2s" repeatCount="indefinite" />
					<animate attributeName="opacity" values="0.8;0.1;0.8" dur="2s" repeatCount="indefinite" />
				</circle>
			`;
			svg += `</svg>`;
			return svg;
		}

		// ═══════════════════════════════════════════════════════
		// SETUP
		// ═══════════════════════════════════════════════════════
		let fetchTime = 0;
		if (actionId && this.lastFetchTime.has(actionId)) {
			fetchTime = this.lastFetchTime.get(actionId) || 0;
		}

		const quiet = actionId ? this.quiet.get(actionId) : undefined;
		const isQuiet = quiet !== undefined && Date.now() < quiet.until + 90000; // Until the next poll tick
		const isStale = !isQuiet && fetchTime > 0
			&& (Date.now() - fetchTime >= 110000 || (actionId !== undefined && this.failures.has(actionId)));

		const getSafeSize = (text: string, maxW: number, defaultSize: number, w: number = 0.6): number => {
			const est = text.length * (defaultSize * w);
			return est > maxW ? Math.floor(defaultSize * (maxW / est)) : defaultSize;
		};

		const c1 = busColor1 || "#00E5FF";
		const c2 = busColor2 || "#FF6B00";

		// Parse line configs
		const configs = new Map<string, { color: string, text: string }>();
		if (rawConfigs) {
			for (const l of rawConfigs.split('\n')) {
				const p = l.split(',');
				if (p.length >= 3) configs.set(p[0].trim(), { color: p[1].trim(), text: p[2].trim() });
			}
		}

		// ═══════════════════════════════════════════════════════
		// SCROLLING GROUP
		// ═══════════════════════════════════════════════════════
		svg += `<g transform="translate(0, ${-offsetY})">`;

		// ───────────────────────────────────────────────────────
		// SLOT HELPERS
		// ───────────────────────────────────────────────────────
		const getSlotType = (pg: number, sl: number): 'bus' | 'credits' | 'empty' => {
			const idx = pg * 2 + sl;
			if (idx < allLines.length) return 'bus';
			if (idx === allLines.length) return 'credits';
			return 'empty';
		};

		const drawSeparator = (yPos: number) =>
			`<line x1="20" y1="${yPos}" x2="124" y2="${yPos}" stroke="url(#sepFade)" stroke-width="1" />`;

		// ───────────────────────────────────────────────────────
		// CREDITS BLOCK
		// ───────────────────────────────────────────────────────
		const drawCreditsBlock = (vi: number) => {
			const y = 8 + (vi * (panelHeight + 12));
			const mid = y + panelHeight / 2;
			let ts = "--:--";
			if (fetchTime > 0) {
				const d = new Date(fetchTime);
				ts = `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
			}
			return `
				<rect x="8" y="${y + 2}" width="128" height="${panelHeight}" fill="#000" opacity="0.45" rx="10" />
				<rect x="8" y="${y}" width="128" height="${panelHeight}" fill="url(#cardBg)" rx="10" stroke="#1B2332" stroke-width="0.5" stroke-opacity="0.5" />
				<rect x="11" y="${y + 6}" width="3" height="${panelHeight - 12}" rx="1.5" fill="#6366F1" opacity="0.5" />
				<text x="72" y="${mid - 10}" font-family="Inter,Roboto,sans-serif" font-size="10" font-weight="500" fill="#9CA3AF" text-anchor="middle" letter-spacing="1">MADE BY</text>
				<text x="72" y="${mid + 4}" font-family="Inter,Roboto,sans-serif" font-size="13" font-weight="900" fill="#F0F6FC" text-anchor="middle">miketsak.gr</text>
				<text x="72" y="${mid + 18}" font-family="Inter,Roboto,sans-serif" font-size="10" font-weight="400" fill="#9CA3AF" text-anchor="middle">${ts}</text>
			`;
		};

		// ───────────────────────────────────────────────────────
		// BUS BLOCK (the core visual)
		// ───────────────────────────────────────────────────────
		const drawBlock = (line: BusData, vi: number) => {
			const y = 8 + (vi * (panelHeight + 12));
			const mid = y + panelHeight / 2;

			const lc = configs.get(line.lineId);
			const accent = lc ? lc.color : ((vi % 2 === 0) ? c1 : c2);
			const label  = lc ? lc.text  : line.lineId;

			let s = '';

			// ▸ Card shell: shadow + background + thin border
			s += `<rect x="8" y="${y + 2}" width="128" height="${panelHeight}" fill="#000" opacity="0.45" rx="10" />`;
			s += `<rect x="8" y="${y}" width="128" height="${panelHeight}" fill="url(#cardBg)" rx="10" stroke="#1B2332" stroke-width="0.5" stroke-opacity="0.5" />`;

			// ▸ Accent bar — glowing vertical stripe on the left edge
			s += `<rect x="11" y="${y + 6}" width="3" height="${panelHeight - 12}" rx="1.5" fill="${accent}" opacity="0.9" />`;
			s += `<rect x="10" y="${y + 6}" width="5" height="${panelHeight - 12}" rx="2.5" fill="${accent}" opacity="0.12" />`;

			// ▸ Line ID badge
			const idSz = getSafeSize(label, 28, 12, 0.65);
			const badgeW = Math.max(28, label.length * idSz * 0.55 + 12);
			const badgeX = 18;
			s += `<rect x="${badgeX}" y="${mid - 10}" width="${badgeW}" height="20" fill="#080C14" rx="5" />`;
			s += `<text x="${badgeX + badgeW / 2}" y="${mid}" dominant-baseline="middle" font-family="Inter,Roboto,sans-serif" font-size="${idSz}" font-weight="900" fill="${accent}" text-anchor="middle">${label}</text>`;

			// ▸ Center — Main ETA display
			// etaX sits at the visual center between badge right edge (~50) and right box (94)
			const etaX = 74;
			let isScheduledFallback = false;

			if (line.etaMinutes !== null) {
				// ──── LIVE ETA ────
				const mins = parseInt(line.etaMinutes) || 0;
				const display = `${mins}`;
				const sz = getSafeSize(display, 38, mins >= 100 ? 20 : (mins >= 10 ? 26 : 30), 0.65);

				const numY = mid - 7;
				const barColor = isStale ? '#6B7280' : accent;
				if (!isStale) {
				// Glow halo behind the number (accent-tinted)
				s += `<circle cx="${etaX}" cy="${numY}" r="16" fill="${accent}" opacity="0.06" />`;
				// Stroke glow
				s += `<text x="${etaX}" y="${numY}" dominant-baseline="middle" font-family="Inter,Roboto,sans-serif" font-size="${sz}" font-weight="900" fill="${accent}" opacity="0.15" text-anchor="middle" stroke="${accent}" stroke-width="4">${display}</text>`;
				}
				// Main number, dimmed when it can no longer be trusted
				s += `<text x="${etaX}" y="${numY}" dominant-baseline="middle" font-family="Inter,Roboto,sans-serif" font-size="${sz}" font-weight="900" fill="${isStale ? '#7D8590' : '#F0F6FC'}" text-anchor="middle">${display}</text>`;
				// "MIN" sublabel
				s += `<text x="${etaX}" y="${mid + 14}" dominant-baseline="middle" font-family="Inter,Roboto,sans-serif" font-size="11" font-weight="700" fill="#9CA3AF" text-anchor="middle">MIN</text>`;

				// ▸ Proximity progress bar
				const barY = y + panelHeight - 5;
				const barX = 18;
				const barMaxW = 66;
				const pct = Math.max(0.08, Math.min(1, 1 - (mins / 40)));
				const barW = Math.round(barMaxW * pct);
				// Track
				s += `<rect x="${barX}" y="${barY}" width="${barMaxW}" height="2" rx="1" fill="#111827" />`;
				// Fill
				s += `<rect x="${barX}" y="${barY}" width="${barW}" height="2" rx="1" fill="${barColor}" opacity="0.55" />`;
				// Bright tip
				if (barW > 3) {
					s += `<rect x="${barX + barW - 3}" y="${barY}" width="3" height="2" rx="1" fill="${barColor}" />`;
				}
			} else {
				// ──── SCHEDULED FALLBACK ────
				isScheduledFallback = true;
				const schedDisplay = line.scheduledTerminalDepartures[0] || "--:--";
				const sz = getSafeSize(schedDisplay, 40, 16, 0.65);

				s += `<text x="${etaX}" y="${mid - 5}" dominant-baseline="middle" font-family="Inter,Roboto,sans-serif" font-size="${sz}" font-weight="800" fill="#D1D5DB" text-anchor="middle">${schedDisplay}</text>`;
				s += `<text x="${etaX}" y="${mid + 11}" dominant-baseline="middle" font-family="Inter,Roboto,sans-serif" font-size="10" font-weight="700" fill="#9CA3AF" text-anchor="middle">SCHED</text>`;
			}

			// ▸ Right column — upcoming scheduled departures
			let t1: string, t2: string;
			if (isScheduledFallback) {
				t1 = line.scheduledTerminalDepartures[1] || "";
				t2 = line.scheduledTerminalDepartures[2] || "";
			} else {
				t1 = line.scheduledTerminalDepartures[0] || "";
				t2 = line.scheduledTerminalDepartures[1] || "";
			}

			const rBoxX = 94, rBoxW = 38;
			const rAnchor = rBoxX + rBoxW / 2;

			// Right column box (always drawn for visual consistency)
			s += `<rect x="${rBoxX}" y="${y + 8}" width="${rBoxW}" height="${panelHeight - 16}" rx="5" fill="url(#schedBox)" stroke="#1B2332" stroke-width="0.5" stroke-opacity="0.3" />`;

			if (t1 && t2) {
				s += `<text x="${rAnchor}" y="${mid - 8}" dominant-baseline="middle" font-family="Inter,Roboto,sans-serif" font-size="12" font-weight="600" fill="#D1D5DB" text-anchor="middle">${t1}</text>`;
				s += `<text x="${rAnchor}" y="${mid + 9}" dominant-baseline="middle" font-family="Inter,Roboto,sans-serif" font-size="12" font-weight="500" fill="#9CA3AF" text-anchor="middle">${t2}</text>`;
			} else if (t1) {
				s += `<text x="${rAnchor}" y="${mid}" dominant-baseline="middle" font-family="Inter,Roboto,sans-serif" font-size="12" font-weight="600" fill="#D1D5DB" text-anchor="middle">${t1}</text>`;
			} else {
				// Empty — subtle dot
				s += `<circle cx="${rBoxX + rBoxW / 2}" cy="${mid}" r="1.5" fill="#1F2937" />`;
			}

			return s;
		};

		// ═══════════════════════════════════════════════════════
		// RENDER PAGES
		// ═══════════════════════════════════════════════════════
		// Quiet hours: the first page becomes one large "next bus" view
		const drawQuietPage = (next: string) => {
			const first = allLines.find(l => l.scheduledTerminalDepartures[0] === next);
			const second = allLines.find(l => l !== first);
			const style = (l: BusData, fallback: string) => configs.get(l.lineId) ?? { color: fallback, text: l.lineId };
			const text = (x: number, y: number, size: number, fill: string, anchor: string, value: string) =>
				`<text x="${x}" y="${y}" font-family="Inter,Roboto,sans-serif" font-size="${size}" font-weight="800" fill="${fill}" text-anchor="${anchor}">${value}</text>`;

			let s = '';
			if (first) {
				const { color, text: label } = style(first, c1);
				s += text(14, 28, getSafeSize(label, 64, 20), color, 'start', label);
				s += text(130, 28, 13, '#9CA3AF', 'end', 'NEXT');
			} else {
				s += text(72, 28, 13, '#9CA3AF', 'middle', 'NEXT BUS');
			}
			s += text(72, 78, 44, '#F0F6FC', 'middle', next);
			if (second) {
				const { color, text: label } = style(second, c2);
				s += drawSeparator(94);
				s += text(14, 119, getSafeSize(label, 60, 17), color, 'start', label);
				s += text(130, 119, 17, '#D1D5DB', 'end', second.scheduledTerminalDepartures[0] || '--:--');
			}
			return s;
		};

		const drawPage = (pg: number) => {
			if (isQuiet && pg === 0) return drawQuietPage(quiet.next);
			let s = '';
			for (let slot = 0; slot < 2; slot++) {
				const type = getSlotType(pg, slot);
				if (type === 'bus') s += drawBlock(allLines[pg * 2 + slot], slot);
				else if (type === 'credits') s += drawCreditsBlock(slot);
			}
			if (getSlotType(pg, 1) !== 'empty') s += drawSeparator(71);
			return s;
		};

		svg += drawPage(page1);
		if (page1 !== page2) svg += `<g transform="translate(0, ${H})">${drawPage(page2)}</g>`;

		svg += `</g>`; // end scroll group

		// ═══════════════════════════════════════════════════════
		// FIXED BOTTOM BAR — Status + Pagination (outside scroll)
		// ═══════════════════════════════════════════════════════
		if (fetchTime > 0) {
			const isUpdating = actionId !== undefined && this.slowRefresh.has(actionId);
			const d = new Date(fetchTime);
			const ts = `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
			const color = isUpdating ? '#00AAFF' : isStale ? '#D29922' : isQuiet ? '#6B7280' : '#3FB950';
			const label = isUpdating ? 'UPDATING' : isStale ? `STALE ${ts}` : '';

			svg += `<circle cx="12" cy="139" r="3" fill="${color}" />`;
			if (label) svg += `<text x="19" y="142.5" font-family="Inter,Roboto,sans-serif" font-size="10" font-weight="700" fill="${color}" text-anchor="start">${label}</text>`;
		}

		// Pagination dots
		const maxPages = Math.ceil((allLines.length + 1) / 2);
		const activePage = (offsetY >= 72) ? page2 : page1;

		if (maxPages > 1) {
			const dotsY = 139;
			const dotSpacing = 10;
			const dotsWidth = (maxPages - 1) * dotSpacing;
			const startX = W - 8 - dotsWidth;

			for (let p = 0; p < maxPages; p++) {
				const active = p === activePage;
				const dx = startX + (p * dotSpacing);
				if (active) {
					// Active dot: accent-colored pill
					svg += `<rect x="${dx - 5}" y="${dotsY - 2.5}" width="10" height="5" rx="2.5" fill="#00AAFF" />`;
				} else {
					svg += `<circle cx="${dx}" cy="${dotsY}" r="2" fill="#1F2937" />`;
				}
			}
		}

		svg += `</svg>`;
		return svg;
	}
}
