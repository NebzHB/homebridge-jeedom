/* This file is part of Jeedom.
 *
 * Jeedom is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * Jeedom is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with Jeedom. If not, see <http://www.gnu.org/licenses/>.
 */
/* jshint esversion: 11,node: true */
'use strict';

// -- toBool
// -- Desc : transform to boolean a value
// -- Params --
// -- value : value to convert into boolean
// -- Return : boolean value
function toBool(val) {
	if (val == 'false' || val == '0') {
		return false;
	} else {
		return Boolean(val);
	}
}

// -- truncateBytes / truncate32 / fits32
// -- Desc : Matter's Basic Information string fields (vendorName, productName, serialNumber, nodeLabel) are capped at 32 BYTES (UTF-8) by spec, productLabel at 64 :
// --        an accented letter takes 2 bytes, so "Salle de bain é…" can be 32 characters but 33 bytes. Longer values make the accessory fail to initialize,
// --        or an update of them fail ("Constraint max 32"). Cut on whole characters, never in the middle of one
function truncateBytes(str, max) {
	if (typeof str !== 'string' || Buffer.byteLength(str, 'utf8') <= max) {return str;}
	let out = '';
	for (const ch of str) { // whole code points
		if (Buffer.byteLength(out + ch, 'utf8') > max) {break;}
		out += ch;
	}
	return out;
}
function truncate32(str) {
	return truncateBytes(str, 32);
}
function fits32(str) {
	return Buffer.byteLength(str, 'utf8') <= 32;
}

// -- toBatChargeState
// -- Desc : Matter powerSource.batChargeState enum : 0 = Unknown, 1 = IsCharging, 2 = IsAtFullCharge, 3 = IsNotCharging
// --        Only charging / not charging are known from Jeedom; anything else (e.g. HomeKit's "not chargeable") stays undefined so the attribute is left alone (Unknown)
function toBatChargeState(hapChargingState, Characteristic) {
	if (hapChargingState === Characteristic.ChargingState.CHARGING) {return 1;}
	if (hapChargingState === Characteristic.ChargingState.NOT_CHARGING) {return 3;}
	return undefined;
}

// -- BAT_FULL_PERCENT / deriveBatChargeState
// -- Desc : Jeedom has no "full" information, so IsAtFullCharge (2) is deduced : the BATTERY_CHARGING command says "charging" AND the level is above BAT_FULL_PERCENT.
// --        Not charging stays IsNotCharging whatever the level (a battery slowly draining at 90% isn't "full"); undefined (no charging command) stays undefined
const BAT_FULL_PERCENT = 95;
function deriveBatChargeState(chargeState, percent) {
	if (chargeState === 1 && typeof percent === 'number' && percent > BAT_FULL_PERCENT) {return 2;}
	return chargeState;
}

// -- toMatterIlluminance
// -- Desc : Matter illuminanceMeasurement.measuredValue = 10000 * log10(lux) + 1 (the wiki drops the +1, the Matter spec has it), bounded by the minMeasuredValue / maxMeasuredValue declared in the cluster :
// --        1 (= 1 lux) to 65534 (~3.6 million lux, uint16 max 0xFFFF being reserved for null), the widest range the attributes allow
// --        null when the value isn't numeric; below 1 lux (incl. 0 and negatives) it's clamped to 1 instead of producing 0 or a negative number, and above the range to 65534
const MATTER_ILLUMINANCE_MIN = 1;
const MATTER_ILLUMINANCE_MAX = 65534;
function toMatterIlluminance(lux) {
	if (typeof lux !== 'number' || !Number.isFinite(lux)) {return null;}
	const safeLux = Math.max(lux, 0.0001);
	const measured = Math.round(10000 * Math.log10(safeLux) + 1);
	return Math.min(MATTER_ILLUMINANCE_MAX, Math.max(MATTER_ILLUMINANCE_MIN, measured));
}

// -- percentToMatterLevel / matterLevelToPercent
// -- Desc : Matter levelControl.currentLevel of a light is 1..254 (the Lighting feature reserves 0 for "off"), HomeKit / Jeedom brightness is 0..100 %.
// --        A percent of 0 (light off) gives 1 : the level of an off light is kept by the onOff cluster, not by a level of 0.
// --        Back to percent, never 0 (1 % at least) : a level is a brightness of a light that stays on, turning off goes through onOff.
// --        null when the value isn't numeric
const MATTER_LEVEL_MIN = 1;
const MATTER_LEVEL_MAX = 254;
function percentToMatterLevel(percent) {
	const n = Number(percent);
	if (percent === null || percent === '' || !Number.isFinite(n)) {return null;}
	return Math.min(MATTER_LEVEL_MAX, Math.max(MATTER_LEVEL_MIN, Math.round(n * MATTER_LEVEL_MAX / 100)));
}
function matterLevelToPercent(level) {
	const n = Number(level);
	if (level === null || level === '' || !Number.isFinite(n)) {return null;}
	return Math.min(100, Math.max(1, Math.round(n * 100 / MATTER_LEVEL_MAX)));
}

// -- LOCK_CHECK_MS : time given to a lock to turn before showing Jeedom's state again (see setLockState)
const LOCK_CHECK_MS = 20000;

// -- clampMireds
// -- Desc : Matter colorControl.colorTemperatureMireds must stay within colorTempPhysicalMinMireds..colorTempPhysicalMaxMireds (and 1..65279)
// --        colorMode / enhancedColorMode : 0 = hue/saturation, 1 = xy, 2 = color temperature
const MATTER_MIREDS_MAX = 65279;
const MATTER_COLOR_MODE_HS = 0;
const MATTER_COLOR_MODE_CT = 2;
function clampMireds(mireds, range) {
	return Math.min(range.max, Math.max(range.min, Math.round(mireds)));
}

// -- Color temperature emulated in RGB (color light without Action/Lumière Température Couleur) : 6500 K .. 2000 K, 2700 K at start
const EMULATED_CT_MIN = 153;
const EMULATED_CT_MAX = 500;
const EMULATED_CT_DEFAULT = 370;
// -- after a Matter color (or color temperature) command, Jeedom reports both the color and the color temperature of the light (Zigbee2MQTT does) :
// --  during COLOR_MODE_KEEP_MS the color mode stays the one of the command
const COLOR_MODE_KEEP_MS = 5000;
// -- otherwise the mode is guessed : a color close to the white of the reported color temperature is that white (CT mode), anything else is a color (HS mode)
const WHITE_MAX_HUE_DIFF = 30;
const WHITE_MAX_SAT_DIFF = 25;
const WHITE_MAX_SAT = 15; // below this saturation (both), any hue is a white

// -- Matter colorControl units : currentHue / currentSaturation 0..254 (enhanced hue 0..65535), currentX / currentY = CIE x,y * 65536 (max 65279)
const MATTER_XY_MAX = 65279;
const D65_X = Math.round(0.3127 * 65536);
const D65_Y = Math.round(0.3290 * 65536);
function matterHueToDegrees(hue, isEnhanced) {
	const n = Number(hue);
	if (!Number.isFinite(n)) {return null;}
	return isEnhanced ? n * 360 / 65536 : n * 360 / 254;
}
function matterSatToPercent(saturation) {
	const n = Number(saturation);
	if (!Number.isFinite(n)) {return null;}
	return Math.min(100, Math.max(0, n * 100 / 254));
}

// -- CLOSURE_MOVE_MS : longest time a garage door / gate / window is shown as moving after a Matter command without news from Jeedom
const CLOSURE_MOVE_MS = 60000;

// -- hsToRgb / rgbToHs
// -- Desc : hue (0-360) / saturation (0-100) <-> RGB 0-255 at full value (HomeKit ignores the value of Jeedom's color, the brightness is separate)
function hsToRgb(hue, saturation) {
	const h = (((hue % 360) + 360) % 360) / 60;
	const s = Math.min(100, Math.max(0, saturation)) / 100;
	const i = Math.floor(h);
	const f = h - i;
	const p = 1 - s;
	const q = 1 - s * f;
	const t = 1 - s * (1 - f);
	const rgb = [[1, t, p], [q, 1, p], [p, 1, t], [p, q, 1], [t, p, 1], [1, p, q]][i % 6];
	return {r: Math.round(rgb[0] * 255), g: Math.round(rgb[1] * 255), b: Math.round(rgb[2] * 255)};
}
function rgbToHs(rgb) {
	const max = Math.max(rgb.r, rgb.g, rgb.b);
	const min = Math.min(rgb.r, rgb.g, rgb.b);
	const d = max - min;
	if (max <= 0) {return {h: 0, s: 0};}
	let h = 0;
	if (d > 0) {
		if (max === rgb.r) {h = ((rgb.g - rgb.b) / d) % 6;}
		else if (max === rgb.g) {h = (rgb.b - rgb.r) / d + 2;}
		else {h = (rgb.r - rgb.g) / d + 4;}
		h *= 60;
		if (h < 0) {h += 360;}
	}
	return {h: h, s: d / max * 100};
}

// -- rgbToXy / xyToRgb
// -- Desc : sRGB (0-255, D65) <-> CIE 1931 x,y chromaticity; black gives the D65 white point. xy -> RGB is at full value (brightest channel at 255)
function srgbToLinear(c) {
	c = c / 255;
	return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function linearToSrgb(c) {
	c = Math.min(1, Math.max(0, c));
	return Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055));
}
function rgbToXy(rgb) {
	const r = srgbToLinear(rgb.r);
	const g = srgbToLinear(rgb.g);
	const b = srgbToLinear(rgb.b);
	const X = 0.4124 * r + 0.3576 * g + 0.1805 * b;
	const Y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
	const Z = 0.0193 * r + 0.1192 * g + 0.9505 * b;
	const sum = X + Y + Z;
	if (sum <= 0) {return {x: 0.3127, y: 0.3290};}
	return {x: X / sum, y: Y / sum};
}
function xyToRgb(x, y) {
	if (!Number.isFinite(x) || !Number.isFinite(y) || y <= 0) {return {r: 255, g: 255, b: 255};}
	const X = x / y;
	const Z = (1 - x - y) / y;
	let r = 3.2406 * X - 1.5372 - 0.4986 * Z;
	let g = -0.9689 * X + 1.8758 + 0.0415 * Z;
	let b = 0.0557 * X - 0.2040 + 1.0570 * Z;
	r = Math.max(0, r); g = Math.max(0, g); b = Math.max(0, b); // out of the sRGB gamut : nearest displayable
	const max = Math.max(r, g, b);
	if (max <= 0) {return {r: 255, g: 255, b: 255};}
	return {r: linearToSrgb(r / max), g: linearToSrgb(g / max), b: linearToSrgb(b / max)};
}

// -- miredsToRgb
// -- Desc : RGB (0-255) of a white of a given color temperature (mireds), Tanner Helland's approximation of the black body (good from 1000 K to 40000 K)
function miredsToRgb(mireds) {
	const t = 1000000 / mireds / 100; // Kelvin / 100
	let r, g, b;
	if (t <= 66) {
		r = 255;
		g = 99.4708025861 * Math.log(t) - 161.1195681661;
		b = t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
	} else {
		r = 329.698727446 * Math.pow(t - 60, -0.1332047592);
		g = 288.1221695283 * Math.pow(t - 60, -0.0755148492);
		b = 255;
	}
	const clamp = (v) => Math.round(Math.min(255, Math.max(0, v)));
	return {r: clamp(r), g: clamp(g), b: clamp(b)};
}

// -- isWhiteOf
// -- Desc : is a color (hue 0-360, saturation 0-100) the white of a color temperature (mireds), within what lights report (their RGB of a white differs from the black body's)
function isWhiteOf(hs, mireds) {
	const white = rgbToHs(miredsToRgb(mireds));
	if (hs.s <= WHITE_MAX_SAT && white.s <= WHITE_MAX_SAT) {return true;}
	const hueDiff = Math.abs(((hs.h - white.h) % 360 + 540) % 360 - 180);
	return hueDiff <= WHITE_MAX_HUE_DIFF && Math.abs(hs.s - white.s) <= WHITE_MAX_SAT_DIFF;
}

// -- toBatPercentRemaining
// -- Desc : Matter powerSource.batPercentRemaining is double the percentage (0-200, 100% = 200); null when the value isn't numeric
function toBatPercentRemaining(percent) {
	const n = parseFloat(percent);
	return Number.isFinite(n) ? Math.round(Math.min(Math.max(n, 0), 100) * 2) : null;
}

// -- buildManufacturer
// -- Desc : Build the Matter vendorName; always keep the room, drop the pseudo suffix before resorting to a hard truncate
// -- missingClusterLabel
// -- Desc : what a Matter cluster missing from an accessory is, for the log
function missingClusterLabel(cluster) {
	const labels = {
		carbonMonoxideConcentrationMeasurement: 'de niveau de CO',
		electricalEnergyMeasurement: 'de mesure d\'énergie (consommation / production)',
		electricalPowerMeasurement: 'de mesure de puissance',
		carbonDioxideConcentrationMeasurement: 'de niveau de CO2',
		pm25ConcentrationMeasurement: 'de niveau de PM2.5',
		powerSource: 'de batterie',
	};
	return labels[cluster] || 'de cluster '+cluster;
}

function buildManufacturer(room, origName, pseudo, displayName) {
	const full = room + '>' + origName + (pseudo ? ' (' + displayName + ')' : '');
	if (fits32(full)) {return full;}
	return truncate32(room + '>' + origName);
}

// -- buildSerialNumber
// -- Desc : Build the Matter serialNumber; drop the cosmetic <> wrapper first, then the logicalId, before resorting to a hard truncate
function buildSerialNumber(id, logicalId, configName) {
	const logicalPart = (logicalId && typeof logicalId === 'string') ? '-'+logicalId.replace(/\//g,'\\') : '';
	const withBrackets = '<'+id+logicalPart+'-'+configName+'>';
	if (fits32(withBrackets)) {return withBrackets;}
	const noBrackets = id+logicalPart+'-'+configName;
	if (fits32(noBrackets)) {return noBrackets;}
	const noLogicalId = id+'-'+configName;
	if (fits32(noLogicalId)) {return noLogicalId;}
	return truncate32(noLogicalId);
}

// -- buildSensorAccessory
// -- Desc : Shared skeleton for Matter accessories built from a HomeKit service : read-only sensors (Motion/Occupancy/Contact...) and lights (with handlers)
// -- handlers : optional Matter command handlers (controller -> Jeedom), omitted for read-only sensors; the identify handler is added to every accessory
function buildSensorAccessory(Plateform, eqLogic, Serv, displayName, deviceType, clusters, handlers) {
	const uuid = Plateform.api.hap.uuid.generate('matter-' + Serv.subtype);
	Serv.matterUUID = uuid;
	Serv.matterDisplayName = displayName;
	Plateform.matter.activeUUIDs.add(uuid);
	const accessory = {
		UUID: uuid,
		displayName: truncate32(displayName),
		manufacturer: buildManufacturer(Plateform.rooms[eqLogic.object_id], eqLogic.origName, eqLogic.pseudo, displayName),
		model: ((eqLogic.eqType_name == "jeelink" && eqLogic.real_eqType) ? eqLogic.eqType_name+':'+eqLogic.real_eqType : eqLogic.eqType_name),
		serialNumber: buildSerialNumber(eqLogic.id, eqLogic.logicalId, Plateform.config.name),
		context: {},
		deviceType: deviceType,
		clusters: clusters,
	};
	// Plateform.matter is the JeedomMatter helper (set in index.js right after createHelper)
	accessory.handlers = Object.assign(Plateform.matter.getIdentifyHandlers(displayName), handlers || {});
	Object.assign(accessory.clusters, Plateform.matter.getIdentifyClusters());
	return Plateform.matter.attachPowerSource(eqLogic, accessory);
}

// -- JeedomMatter
// -- Desc : Builds/reads/writes Matter accessories on behalf of a JeedomPlatform instance.
// --        One get/set/push trio per Matter cluster type; buildXAccessory() assembles the descriptor.
// -- Params --
// -- Plateform : the JeedomPlatform instance (.command, .getAccessoryValue, .api, .rooms, .config, .log)
function JeedomMatter(Plateform) {
	this.Plateform = Plateform;
	// Homebridge 2.5.1+ : every handler is optional (a command without one updates the state without calling the plugin, a toggle goes through on/off, a level move through moveToLevel)
	// and a toggle handler, if any, is called INSTEAD of on/off. Before : a command without handler fails.
	this.optionalHandlers = !!(Plateform.api.versionGreaterOrEqual && Plateform.api.versionGreaterOrEqual('2.5.1'));
	// eqLogic id -> Map(Matter accessory UUID -> displayName) of the accessories carrying that eqLogic's powerSource cluster
	this.powerSourceTargets = new Map();
	// eqLogic id -> {percent: last known level 0-100 or null, charge: last known raw charge state (1 charging / 3 not charging) or undefined, sent: last batChargeState sent to Matter}
	// "Full" needs both level and charge, which Jeedom updates separately
	this.powerSourceState = new Map();
	// UUIDs of the Matter accessories built during this run : they must survive the unregistration of a HomeKit accessory sharing their services (see unregisterForAccessory)
	this.activeUUIDs = new Set();
	this.cachedUUIDs = new Map(); // Matter accessories restored from the Homebridge cache : UUID => displayName
	// Matter accessory UUID -> {rebuild: function building its descriptor again from Jeedom's current values, Serv: its HomeKit service} (see refreshAccessory)
	this.rebuilders = new Map();
	this.rebuilding = false; // true while a descriptor is built again : no "built" log
	// Matter accessory UUID -> Set of the clusters its restored accessory doesn't have (e.g. an energy sensor added since it was created) : not updated (see refreshAccessory)
	this.missingClusters = new Map();
	// every build*Accessory remembers how it was called, so a restored accessory can be built again after its registration
	for (const name of Object.getOwnPropertyNames(JeedomMatter.prototype)) {
		if (!/^build\w+Accessory$/.test(name)) {continue;}
		const build = JeedomMatter.prototype[name];
		this[name] = (...args) => {
			const accessory = build.apply(this, args);
			if (accessory && accessory.UUID) {this.rebuilders.set(accessory.UUID, {rebuild: () => build.apply(this, args), Serv: args[1]});}
			return accessory;
		};
	}
}

// -- buildOnOffAccessory
// -- Desc : Build a Matter on/off (outlet) accessory descriptor, reusing the same Serv used by HomeKit
// -- Params --
// -- eqLogic : the jeedom eqLogic
// -- Serv : the HomeKit controlService already built for this device (energy or Switch block)
// -- displayName : name to give to the Matter accessory
// -- Return : the Matter accessory descriptor
JeedomMatter.prototype.buildOnOffAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const uuid = Plateform.api.hap.uuid.generate('matter-' + Serv.subtype);
	Serv.matterUUID = uuid;
	Serv.matterDisplayName = displayName;
	this.activeUUIDs.add(uuid);
	const clusters = {onOff: {onOff: this.getOnOffState(Serv)}};
	const powerValue = this.getPowerState(Serv);
	if (powerValue !== null) {clusters.electricalPowerMeasurement = {activePower: powerValue};}
	const energyAttributes = this.getEnergyAttributes(Serv);
	if (energyAttributes !== null) {clusters.electricalEnergyMeasurement = energyAttributes;}
	const accessory = {
		UUID: uuid,
		displayName: truncate32(displayName),
		manufacturer: buildManufacturer(Plateform.rooms[eqLogic.object_id], eqLogic.origName, eqLogic.pseudo, displayName),
		model: ((eqLogic.eqType_name == "jeelink" && eqLogic.real_eqType) ? eqLogic.eqType_name+':'+eqLogic.real_eqType : eqLogic.eqType_name),
		serialNumber: buildSerialNumber(eqLogic.id, eqLogic.logicalId, Plateform.config.name),
		context: {},
		deviceType: Plateform.api.matter.deviceTypes.OnOffOutlet,
		clusters: Object.assign(clusters, this.getIdentifyClusters()),
		handlers: Object.assign(this.getIdentifyHandlers(displayName), {
			onOff: this.onOffHandlers(
				() => {this.setOnOffState(Serv, true);},
				() => {this.setOnOffState(Serv, false);},
			),
		}),
	};
	return this.attachPowerSource(eqLogic, accessory);
};

// -- getIdentifyHandlers / getIdentifyClusters
// -- Desc : Matter identify handler of every accessory (Apple Home : "Identifier", or while adding it) : logged like HomeKit's identify, and notified to the Jeedom plugin (notifyIdentify).
// --        The identify cluster is also declared in the clusters : after a restart Homebridge restores its accessories from the cache and only puts back
// --        its own behaviors (the ones calling the handlers) for the clusters it finds there, so without it the handler wouldn't be called anymore
JeedomMatter.prototype.getIdentifyHandlers = function(displayName) {
	return {identify: {identify: (request) => {
		// identifyTime 0 = stop identifying (sent by a controller, or by Homebridge 2.6+ when an identify ends early) : nothing to notify
		if (request && Number(request.identifyTime) === 0) {return;}
		this.Plateform.log(displayName, '->Identifié!!! (Matter)');
		this.Plateform.jeedomClient.notifyIdentify(displayName, 'Matter');
	}}};
};
JeedomMatter.prototype.getIdentifyClusters = function() {
	return {identify: {identifyTime: 0}};
};

// -- onOffHandlers
// -- Desc : Matter onOff handlers of an accessory
// -- Params --
// -- on, off : the functions sending the command to Jeedom
// -- Return : {on, off} and, before Homebridge 2.5.1, an empty toggle (a missing handler failed the command; matter.js toggle() called on() or off() itself, which reached the handlers above).
// --          From 2.5.1 a toggle handler is called instead of on/off (Jeedom would not be told) : without one, the toggle goes through on/off.
JeedomMatter.prototype.onOffHandlers = function(on, off) {
	const handlers = {on, off};
	if (!this.optionalHandlers) {handlers.toggle = () => {};}
	return handlers;
};

// -- updateState
// -- Desc : Send a state change to a Matter accessory, unless its accessory doesn't have this cluster (see refreshAccessory) : Homebridge would refuse it and log the error on every change
// -- Return : the promise of updateAccessoryState
JeedomMatter.prototype.updateState = function(uuid, cluster, attributes) {
	const missing = this.missingClusters.get(uuid);
	if (missing && missing.has(cluster)) {return Promise.resolve();}
	return this.Plateform.api.matter.updateAccessoryState(uuid, cluster, attributes);
};

// -- getOnOffState
// -- Desc : Read the current on/off boolean state of a service, as seen by Jeedom
JeedomMatter.prototype.getOnOffState = function(Serv) {
	return toBool(this.Plateform.getAccessoryValue({UUID: this.Plateform.api.hap.Characteristic.On.UUID}, Serv));
};

// -- getPowerState
// -- Desc : Read the current instantaneous power of a service, in milliwatts (Matter unit), or null if no power sensor
JeedomMatter.prototype.getPowerState = function(Serv) {
	if (!Serv.infos.power) {return null;}
	const watts = this.Plateform.getAccessoryValue({UUID: this.Plateform.api.hap.Characteristic.CurrentPowerConsumption.UUID}, Serv);
	return (typeof watts === 'number') ? Math.round(watts * 1000) : null;
};

// -- getEnergyState
// -- Desc : Read the current cumulative consumed energy of a service, in milliwatt-hours (Matter unit), or null if no consumption sensor. May be negative (legacy way of giving a production).
JeedomMatter.prototype.getEnergyState = function(Serv) {
	if (!Serv.infos.consumption) {return null;}
	const kWh = this.Plateform.getAccessoryValue({UUID: this.Plateform.api.hap.Characteristic.TotalPowerConsumption.UUID}, Serv);
	return (typeof kWh === 'number' && Number.isFinite(kWh)) ? Math.round(kWh * 1000000) : null;
};

// -- getProductionState
// -- Desc : Read the current cumulative produced energy (generic type PRODUCTION) of a service, in milliwatt-hours, or null if no production sensor / no usable value.
// --        Same units as CONSUMPTION : kWh, or Wh if the command says so.
JeedomMatter.prototype.getProductionState = function(Serv) {
	if (!Serv.infos.production) {return null;}
	const cmdList = this.Plateform.jeedomClient.getDeviceCmdFromCache(Serv.eqID) || [];
	const cmd = cmdList.find((c) => c.generic_type == 'PRODUCTION' && c.id == Serv.infos.production.id);
	if (!cmd) {return null;}
	let kWh = Number(cmd.currentValue);
	if (cmd.currentValue === '' || cmd.currentValue === null || !Number.isFinite(kWh)) {return null;}
	if (Serv.infos.production.unite && Serv.infos.production.unite.toLowerCase() == 'wh') {kWh = kWh / 1000;}
	return Math.round(kWh * 1000000);
};

// -- getEnergyAttributes
// -- Desc : Matter electricalEnergyMeasurement attributes of a service : always imported AND exported (Homebridge picks the cluster features from the declared attributes at registration, so both must exist from the start).
// --        With a PRODUCTION command : exported = production, imported = consumption (negative ignored).
// --        Without : exported = a negative consumption (legacy), imported = a positive one.
// -- Return : {cumulativeEnergyImported, cumulativeEnergyExported} in mWh, or null if there is no consumption nor production sensor
JeedomMatter.prototype.getEnergyAttributes = function(Serv) {
	const consumed = this.getEnergyState(Serv);
	let imported, exported;
	if (Serv.infos.production) {
		const produced = this.getProductionState(Serv);
		if (consumed === null && produced === null) {return null;}
		imported = Math.max(consumed || 0, 0);
		exported = Math.max(produced || 0, 0);
	} else {
		if (consumed === null) {return null;}
		imported = Math.max(consumed, 0);
		exported = Math.max(-consumed, 0);
	}
	return {cumulativeEnergyImported: {energy: imported + 0}, cumulativeEnergyExported: {energy: exported + 0}}; // + 0 : no -0
};

// -- setOnOffState
// -- Desc : Send an on/off command to Jeedom on behalf of a Matter controller
JeedomMatter.prototype.setOnOffState = function(Serv, value) {
	this.Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'):'+value);
	this.Plateform.command(value ? 'turnOn' : 'turnOff', null, Serv);
};

// -- pushOnOffState
// -- Desc : Push a state change coming from Jeedom to the Matter controller; no-op if Serv isn't a Matter accessory
// -- value : already-sanitized boolean, reused as-is (avoids a 2nd getAccessoryValue call and its fakegato side effect)
// -- logMessage : shared "cause" text also logged for the HomeKit push; destination name is appended per-destination
JeedomMatter.prototype.pushOnOffState = function(Serv, value, logMessage) {
	if (!Serv.matterUUID) {return;}
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	this.updateState(Serv.matterUUID, 'onOff', {onOff: value}).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter onOff :',err);
	});
};

// -- pushPowerState
// -- Desc : Push an instantaneous power change (Watts) coming from Jeedom to the Matter controller; no-op if Serv isn't a Matter accessory
JeedomMatter.prototype.pushPowerState = function(Serv, watts, logMessage) {
	if (!Serv.matterUUID) {return;}
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	this.updateState(Serv.matterUUID, 'electricalPowerMeasurement', {activePower: Math.round(watts * 1000)}).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter electricalPowerMeasurement :',err);
	});
};

// -- pushEnergyState
// -- Desc : Push the cumulative energy (imported and exported, read again from Jeedom's cache) to the Matter controller; no-op if Serv isn't a Matter accessory
JeedomMatter.prototype.pushEnergyState = function(Serv, logMessage) {
	if (!Serv.matterUUID) {return;}
	const attributes = this.getEnergyAttributes(Serv);
	if (attributes === null) {return;}
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	this.updateState(Serv.matterUUID, 'electricalEnergyMeasurement', attributes).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter electricalEnergyMeasurement :',err);
	});
};

// -- buildValveAccessory
// -- Desc : Build a Matter water valve from the HomeKit Valve service (faucet, irrigation, generic valve).
// --        Controllers may not know this type (Apple Home doesn't show it) : HomeKit keeps its own accessory.
JeedomMatter.prototype.buildValveAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const clusters = {valveConfigurationAndControl: this.getValveAttributes(Serv)};
	const handlers = {valveConfigurationAndControl: {
		open: (request) => {this.setValve(Serv, true, request);},
		close: () => {this.setValve(Serv, false);},
	}};
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.WaterValve, clusters, handlers);
};

// -- getValveAttributes
// -- Desc : Matter valveConfigurationAndControl attributes : state 0 = closed, 1 = open (null = unknown), remaining duration in seconds (Info/Valve générique Durée restante) or null
JeedomMatter.prototype.getValveAttributes = function(Serv) {
	const Plateform = this.Plateform;
	const Characteristic = Plateform.api.hap.Characteristic;
	const value = Plateform.getAccessoryValue({UUID: Characteristic.Active.UUID}, Serv);
	const state = (value === 'no_response' || value === undefined || value === null || value === '') ? null : (toBool(value) ? 1 : 0);
	const attributes = {currentState: state, targetState: state};
	if (Serv.infos.remainingDuration) {
		const seconds = parseInt(Plateform.getAccessoryValue({UUID: Characteristic.RemainingDuration.UUID}, Serv));
		attributes.remainingDuration = (state === 1 && seconds > 0) ? seconds : null;
	}
	return attributes;
};

// -- setValve
// -- Desc : Open / close a valve on behalf of a Matter controller. A duration asked with the opening is sent first, when Jeedom has Action/Valve générique Durée
// --        Homebridge shows the new state as soon as the command is sent : Jeedom's state again 5 s later, in case the valve didn't follow
JeedomMatter.prototype.setValve = function(Serv, open, request) {
	const Plateform = this.Plateform;
	if (open ? !Serv.actions.on : !Serv.actions.off) {
		throw new Error(Serv.matterDisplayName+' : pas de commande pour '+(open ? 'ouvrir' : 'fermer')+' dans Jeedom, rien n\'est envoyé');
	}
	Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'):'+(open ? 'ouvrir' : 'fermer'));
	const send = () => {
		Plateform.setAccessoryValue(open ? 1 : 0, {UUID: Plateform.api.hap.Characteristic.Active.UUID}, Serv);
		clearTimeout(Serv.matterValveTimer);
		Serv.matterValveTimer = setTimeout(() => {this.pushValveState(Serv, null);}, 5000);
	};
	const duration = request ? Number(request.openDuration) : 0;
	if (open && duration > 0 && Serv.actions.setDuration) {
		Plateform.jeedomClient.executeDeviceAction(Serv.actions.setDuration.id, 'setDuration', duration).then((response) => {
			Plateform.log('info','[Commande envoyée à Jeedom]','cmdId:'+Serv.actions.setDuration.id,'action:setDuration','value: '+duration,'response:'+JSON.stringify(response));
		}).catch((err) => {
			Plateform.log('error','Erreur à l\'envoi de la durée vers '+Serv.actions.setDuration.id, err);
		}).then(send);
	} else {
		send();
	}
};

// -- pushValveState
// -- Desc : Push the state of a valve to the Matter controller; no-op if Serv isn't a Matter accessory
JeedomMatter.prototype.pushValveState = function(Serv, logMessage) {
	if (!Serv.matterUUID) {return;}
	if (logMessage) {this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);}
	this.updateState(Serv.matterUUID, 'valveConfigurationAndControl', this.getValveAttributes(Serv)).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter valveConfigurationAndControl :',err);
	});
};

// -- buildMotionAccessory / getMotionState / pushMotionState
// -- Desc : Matter has no separate "motion" concept; this maps to the same OccupancySensing cluster as Occupancy below
JeedomMatter.prototype.buildMotionAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const clusters = {occupancySensing: {occupancy: {occupied: this.getMotionState(Serv)}}};
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.MotionSensor, clusters);
};
JeedomMatter.prototype.getMotionState = function(Serv) {
	return toBool(this.Plateform.getAccessoryValue({UUID: this.Plateform.api.hap.Characteristic.MotionDetected.UUID}, Serv));
};
JeedomMatter.prototype.pushMotionState = function(Serv, value, logMessage) {
	if (!Serv.matterUUID) {return;}
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	this.updateState(Serv.matterUUID, 'occupancySensing', {occupancy: {occupied: value}}).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter occupancySensing :',err);
	});
};

// -- buildModeAccessory
// -- Desc : Build a Matter outlet from a mode (plugin Mode), on when the mode is the current one, like the HomeKit switch.
// --        Turning it on sets the mode, turning it off goes back to the previous one (refused when Jeedom has no command for it, or when the mode isn't the current one).
// --        Its changes are pushed by pushOnOffState, every mode of the equipment being read again when the mode changes.
JeedomMatter.prototype.buildModeAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const set = (value) => {
		Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'):'+value);
		Plateform.setAccessoryValue(value ? 1 : 0, {UUID: Plateform.api.hap.Characteristic.On.UUID}, Serv);
	};
	const handlers = {onOff: this.onOffHandlers(
		() => {set(true);},
		() => {
			if (!this.getOnOffState(Serv)) {return;} // not the current mode : nothing to leave
			if (!Serv.actions.set_state_previous) {
				throw new Error(Serv.matterDisplayName+' : pas de commande « mode précédent » dans Jeedom, rien n\'est envoyé');
			}
			set(false);
		},
	)};
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.OnOffOutlet, {onOff: {onOff: this.getOnOffState(Serv)}}, handlers);
};

// -- buildOccupancyAccessory / getOccupancyState / pushOccupancyState
JeedomMatter.prototype.buildOccupancyAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const clusters = {occupancySensing: {occupancy: {occupied: this.getOccupancyState(Serv)}}};
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.MotionSensor, clusters);
};
JeedomMatter.prototype.getOccupancyState = function(Serv) {
	const Plateform = this.Plateform;
	const val = Plateform.getAccessoryValue({UUID: Plateform.api.hap.Characteristic.OccupancyDetected.UUID}, Serv);
	return val === Plateform.api.hap.Characteristic.OccupancyDetected.OCCUPANCY_DETECTED;
};
JeedomMatter.prototype.pushOccupancyState = function(Serv, value, logMessage) {
	if (!Serv.matterUUID) {return;}
	const occupied = (value === this.Plateform.api.hap.Characteristic.OccupancyDetected.OCCUPANCY_DETECTED);
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	this.updateState(Serv.matterUUID, 'occupancySensing', {occupancy: {occupied: occupied}}).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter occupancySensing :',err);
	});
};

// -- buildPushAccessory
// -- Desc : Build a Matter outlet from an action without state (PUSH_BUTTON, GENERIC_ACTION, camera moves, buttons of a flap without state) : turning it on sends the action, then it goes back off by itself,
// --        like the HomeKit switch.
JeedomMatter.prototype.buildPushAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const release = () => {
		this.updateState(Serv.matterUUID, 'onOff', {onOff: false}).catch((err) => {
			Plateform.log('error','Erreur de MAJ Matter onOff :',err);
		});
	};
	const handlers = {onOff: this.onOffHandlers(
		() => {
			Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'): appui');
			Plateform.command('Pushed', null, Serv);
			setTimeout(release, 500);
		},
		() => {},
	)};
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.OnOffOutlet, {onOff: {onOff: false}}, handlers);
};

// -- buildContactAccessory / getContactState / pushContactState
JeedomMatter.prototype.buildContactAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const clusters = {booleanState: {stateValue: this.getContactState(Serv)}};
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.ContactSensor, clusters);
};
JeedomMatter.prototype.getContactState = function(Serv) {
	const Plateform = this.Plateform;
	const val = Plateform.getAccessoryValue({UUID: Plateform.api.hap.Characteristic.ContactSensorState.UUID}, Serv);
	// Matter booleanState (ContactSensor) : true = fermé (contact détecté), false = ouvert
	return val === Plateform.api.hap.Characteristic.ContactSensorState.CONTACT_DETECTED;
};
JeedomMatter.prototype.pushContactState = function(Serv, value, logMessage) {
	if (!Serv.matterUUID) {return;}
	// Correction : l'état 'closed' est true quand le contact est détecté
	const closed = (value === this.Plateform.api.hap.Characteristic.ContactSensorState.CONTACT_DETECTED);
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	this.updateState(Serv.matterUUID, 'booleanState', {stateValue: closed}).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter booleanState :',err);
	});
};

// -- buildLockAccessory / getLockState / setLockState / pushLockState
// -- Desc : Matter doorLock.lockState enum : 0 = NotFullyLocked, 1 = Locked, 2 = Unlocked, null = unknown
JeedomMatter.prototype.buildLockAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const clusters = {doorLock: {
		lockState: this.getLockState(Serv),
		lockType: 0, // DeadBolt
		actuatorEnabled: true,
		operatingMode: 0, // Normal
	}};
	const handlers = {doorLock: {
		lockDoor: () => {this.setLockState(Serv, true);},
		unlockDoor: () => {this.setLockState(Serv, false);},
	}};
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.DoorLock, clusters, handlers);
};
JeedomMatter.prototype.getLockState = function(Serv) {
	const Characteristic = this.Plateform.api.hap.Characteristic;
	switch (this.Plateform.getAccessoryValue({UUID: Characteristic.LockCurrentState.UUID}, Serv)) {
		case Characteristic.LockCurrentState.SECURED : return 1;
		case Characteristic.LockCurrentState.UNSECURED : return 2;
		case Characteristic.LockCurrentState.JAMMED : return 0;
		default : return null; // unknown, or equipment offline
	}
};
// -- setLockState : throws (the command fails in the controller, the state stays) when Jeedom has no command for it
// --        Homebridge shows the new state as soon as the command is sent : Jeedom's state again after LOCK_CHECK_MS, in case the lock didn't move
JeedomMatter.prototype.setLockState = function(Serv, lock) {
	const Plateform = this.Plateform;
	const Characteristic = Plateform.api.hap.Characteristic;
	if (lock ? !Serv.actions.off : !Serv.actions.on) {
		throw new Error(Serv.matterDisplayName+' : pas de type générique "Action/Serrure Bouton '+(lock ? 'Fermer' : 'Ouvrir')+'", rien n\'est envoyé');
	}
	Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'):'+(lock ? 'verrouiller' : 'déverrouiller'));
	Plateform.setAccessoryValue(lock ? Characteristic.LockTargetState.SECURED : Characteristic.LockTargetState.UNSECURED, {UUID: Characteristic.LockTargetState.UUID}, Serv);
	clearTimeout(Serv.matterLockTimer);
	Serv.matterLockTimer = setTimeout(() => {this.pushLockState(Serv, null);}, LOCK_CHECK_MS);
};
JeedomMatter.prototype.pushLockState = function(Serv, logMessage) {
	if (!Serv.matterUUID) {return;}
	if (logMessage) {this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);}
	this.updateState(Serv.matterUUID, 'doorLock', {lockState: this.getLockState(Serv)}).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter doorLock :',err);
	});
};

// -- buildTemperatureAccessory / getTemperatureState / pushTemperatureState
// -- Desc : Matter's temperatureMeasurement.measuredValue is int16, hundredths of a degree Celsius
JeedomMatter.prototype.buildTemperatureAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const clusters = {temperatureMeasurement: {measuredValue: this.getTemperatureState(Serv)}};
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.TemperatureSensor, clusters);
};
JeedomMatter.prototype.getTemperatureState = function(Serv) {
	const celsius = this.Plateform.getAccessoryValue({UUID: this.Plateform.api.hap.Characteristic.CurrentTemperature.UUID}, Serv);
	return (typeof celsius === 'number') ? Math.round(celsius * 100) : null;
};
JeedomMatter.prototype.pushTemperatureState = function(Serv, value, logMessage) {
	if (!Serv.matterUUID) {return;}
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	this.updateState(Serv.matterUUID, 'temperatureMeasurement', {measuredValue: Math.round(value * 100)}).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter temperatureMeasurement :',err);
	});
};

// -- Matter thermostat systemMode
const MATTER_THERMO_OFF = 0;
const MATTER_THERMO_AUTO = 1;
const MATTER_THERMO_COOL = 3;
const MATTER_THERMO_HEAT = 4;

// -- buildThermostatAccessory
// -- Desc : Build a Matter thermostat from the HomeKit Thermostat service (one setpoint in Jeedom).
// --        No Auto in Matter : it needs two setpoints. Heat (or Cool if the thermostat only cools) also stands for Jeedom's Auto (the setpoint followed, without a mode).
JeedomMatter.prototype.buildThermostatAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const matter = Plateform.api.matter;
	const offer = this.getThermostatOffer(Serv);
	const features = [];
	if (offer.heat) {features.push('Heating');}
	if (offer.cool) {features.push('Cooling');}
	const deviceType = matter.deviceTypes.Thermostat.with(matter.deviceRequirements.Thermostat.ThermostatServer.with(...features));
	const handlers = {thermostat: {
		systemModeChange: (request) => {this.setThermostatMode(Serv, request.systemMode);},
		occupiedHeatingSetpointChange: (request) => {this.setThermostatSetpoint(Serv, 'H', request.occupiedHeatingSetpoint);},
		occupiedCoolingSetpointChange: (request) => {this.setThermostatSetpoint(Serv, 'C', request.occupiedCoolingSetpoint);},
	}};
	if (offer.heat && offer.cool && !Serv.thermo.hideAuto && !this.rebuilding) {
		Plateform.log('|info','Matter : le mode Auto n\'est pas proposé (il demande deux consignes), seulement Chauffer, Refroidir et Éteint');
	}
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, deviceType, {thermostat: this.getThermostatAttributes(Serv)}, handlers);
};

// -- getThermostatOffer
// -- Desc : what a thermostat with one setpoint can do in Matter : {heat, cool}. Cooling only if its mode is configured in the plugin, heating otherwise
JeedomMatter.prototype.getThermostatOffer = function(Serv) {
	const modes = Serv.thermo || {};
	return {heat: !!(modes.chauf || !modes.clim), cool: !!modes.clim};
};

// -- getThermostatAttributes
// -- Desc : Matter thermostat attributes of a thermostat with one setpoint, from Jeedom. Temperatures are in 0.01 °C.
// --        Its setpoint is given as heating and as cooling setpoint : the app shows the one of the current mode
JeedomMatter.prototype.getThermostatAttributes = function(Serv) {
	const Plateform = this.Plateform;
	const C = Plateform.api.hap.Characteristic;
	const offer = this.getThermostatOffer(Serv);
	const read = (characteristic) => {
		const value = parseFloat(Plateform.getAccessoryValue({UUID: characteristic.UUID}, Serv));
		return Number.isFinite(value) ? Math.round(value * 100) : null;
	};
	const props = Serv.getCharacteristic(C.TargetTemperature).props;
	const min = Math.round(props.minValue * 100);
	const max = Math.round(props.maxValue * 100);
	const value = read(C.TargetTemperature);
	const setpoint = Math.min(max, Math.max(min, value === null ? min : value));
	const attributes = {
		externalMeasuredIndoorTemperature: Serv.infos.temperature ? read(C.CurrentTemperature) : null,
		systemMode: this.getThermostatMode(Serv),
		controlSequenceOfOperation: (offer.heat && offer.cool) ? 4 : (offer.cool ? 0 : 2), // 4 = heating and cooling, 0 = cooling only, 2 = heating only
	};
	if (Serv.infos.state || Serv.infos.state_name) { // without them, HomeKit's current state is only the mode
		const running = Plateform.getAccessoryValue({UUID: C.CurrentHeatingCoolingState.UUID}, Serv);
		attributes.thermostatRunningState = {heat: offer.heat && running === C.CurrentHeatingCoolingState.HEAT, cool: offer.cool && running === C.CurrentHeatingCoolingState.COOL};
	}
	if (offer.heat) {
		Object.assign(attributes, {occupiedHeatingSetpoint: setpoint, absMinHeatSetpointLimit: min, absMaxHeatSetpointLimit: max, minHeatSetpointLimit: min, maxHeatSetpointLimit: max});
	}
	if (offer.cool) {
		Object.assign(attributes, {occupiedCoolingSetpoint: setpoint, absMinCoolSetpointLimit: min, absMaxCoolSetpointLimit: max, minCoolSetpointLimit: min, maxCoolSetpointLimit: max});
	}
	return attributes;
};

// -- getThermostatMode
// -- Desc : Matter systemMode of a thermostat with one setpoint : 0 = off, 3 = cool, 4 = heat.
// --        Jeedom's Auto on a thermostat that heats and cools : what it's doing, else the last one shown
JeedomMatter.prototype.getThermostatMode = function(Serv) {
	const Plateform = this.Plateform;
	const C = Plateform.api.hap.Characteristic;
	const offer = this.getThermostatOffer(Serv);
	const target = Plateform.getAccessoryValue({UUID: C.TargetHeatingCoolingState.UUID}, Serv);
	if (target === C.TargetHeatingCoolingState.OFF) {return MATTER_THERMO_OFF;}
	let mode;
	if (!offer.cool) {mode = MATTER_THERMO_HEAT;}
	else if (!offer.heat || target === C.TargetHeatingCoolingState.COOL) {mode = MATTER_THERMO_COOL;}
	else if (target === C.TargetHeatingCoolingState.HEAT) {mode = MATTER_THERMO_HEAT;}
	else {
		const running = Plateform.getAccessoryValue({UUID: C.CurrentHeatingCoolingState.UUID}, Serv);
		if (running === C.CurrentHeatingCoolingState.COOL) {mode = MATTER_THERMO_COOL;}
		else if (running === C.CurrentHeatingCoolingState.HEAT) {mode = MATTER_THERMO_HEAT;}
		else {mode = Serv.matterLastMode || MATTER_THERMO_HEAT;}
	}
	Serv.matterLastMode = mode;
	return mode;
};

// -- setThermostatMode
// -- Desc : Change the mode of a thermostat with one setpoint on behalf of a Matter controller. A mode without command in the plugin is refused : Homebridge puts the previous one back
JeedomMatter.prototype.setThermostatMode = function(Serv, systemMode) {
	const Plateform = this.Plateform;
	const C = Plateform.api.hap.Characteristic;
	const modes = Serv.thermo || {};
	const label = {[MATTER_THERMO_OFF]: 'Éteint', [MATTER_THERMO_HEAT]: 'Chauffage', [MATTER_THERMO_COOL]: 'Climatisation'}[systemMode] || systemMode;
	let target;
	let resend = false;
	if (systemMode === MATTER_THERMO_OFF && modes.off) {target = C.TargetHeatingCoolingState.OFF;}
	else if (systemMode === MATTER_THERMO_COOL && modes.clim) {target = C.TargetHeatingCoolingState.COOL;}
	else if (systemMode === MATTER_THERMO_HEAT && modes.chauf) {target = C.TargetHeatingCoolingState.HEAT;}
	else if (systemMode === MATTER_THERMO_HEAT && !modes.clim && !modes.hideAuto) { // no heating mode : Jeedom's Auto, its command or else the setpoint sent again
		if (modes.auto) {target = C.TargetHeatingCoolingState.AUTO;}
		else {resend = !!Serv.actions.set_setpoint;}
	}
	if (target === undefined && !resend) {
		throw new Error(Serv.matterDisplayName+' : mode '+label+' non configuré dans le plugin (personnalisation des modes du thermostat), rien n\'est envoyé');
	}
	Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'): mode '+label);
	Serv.matterModePending = {mode: systemMode, until: Date.now() + 3000};
	if (resend) {
		const setpoint = parseFloat(Plateform.getAccessoryValue({UUID: C.TargetTemperature.UUID}, Serv));
		if (Number.isFinite(setpoint)) {this.sendThermostatSetpoint(Serv, setpoint);}
	} else {
		Plateform.setAccessoryValue(target, {UUID: C.TargetHeatingCoolingState.UUID}, Serv);
	}
	clearTimeout(Serv.matterModeTimer);
	Serv.matterModeTimer = setTimeout(() => {this.pushThermostatState(Serv, null);}, 3100); // Jeedom's mode again if it didn't follow
};

// -- setThermostatSetpoint
// -- Desc : Change the setpoint of a thermostat with one setpoint on behalf of a Matter controller, rounded to 0.5 °C like HomeKit.
// --        A thermostat that heats and cools has two setpoints in Matter for the one of Jeedom : the one of the current mode counts, the other one follows
// -- which : 'H' (heating) or 'C' (cooling)
JeedomMatter.prototype.setThermostatSetpoint = function(Serv, which, value) {
	if (!Serv.actions.set_setpoint) {
		throw new Error(Serv.matterDisplayName+' : pas de commande pour la consigne dans Jeedom, rien n\'est envoyé');
	}
	if (!Number.isFinite(Number(value))) {return;}
	const Plateform = this.Plateform;
	const asked = Serv.matterSetpointAsked = Serv.matterSetpointAsked || {};
	asked[which] = Math.round(Number(value) / 50) / 2;
	const hold = (celsius, delay) => { // Jeedom's setpoint isn't pushed back while the new one is on its way
		const pending = {value: Math.round(celsius * 100), until: Date.now() + delay};
		Serv.matterSetpoints = {H: {pending: pending}, C: {pending: pending}};
	};
	hold(asked[which], 4000);
	clearTimeout(Serv.matterSetpointTimer);
	Serv.matterSetpointTimer = setTimeout(() => { // while a finger moves on the setpoint : the last one
		Serv.matterSetpointAsked = {};
		const pendingMode = Serv.matterModePending;
		const mode = (pendingMode && Date.now() < pendingMode.until) ? pendingMode.mode : this.getThermostatMode(Serv);
		let celsius;
		if (mode === MATTER_THERMO_COOL) {celsius = asked.C;}
		else if (mode === MATTER_THERMO_HEAT) {celsius = asked.H;}
		else {celsius = asked.H !== undefined ? asked.H : asked.C;}
		if (celsius === undefined) { // only the setpoint of the other mode : not Jeedom's one, put back
			Serv.matterSetpoints = {};
			this.pushThermostatState(Serv, null);
			return;
		}
		hold(celsius, 3500);
		Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'): consigne '+celsius);
		this.sendThermostatSetpoint(Serv, celsius);
		setTimeout(() => {this.pushThermostatState(Serv, null);}, 3600); // Jeedom's setpoint again if it didn't follow
	}, 500);
};

// -- sendThermostatSetpoint
// -- Desc : send a setpoint (°C) to Jeedom, for a thermostat with one setpoint
JeedomMatter.prototype.sendThermostatSetpoint = function(Serv, celsius) {
	const Plateform = this.Plateform;
	const id = Serv.actions.set_setpoint.id;
	Plateform.jeedomClient.executeDeviceAction(id, 'setTargetLevel', celsius).then((response) => {
		Plateform.log('info','[Commande envoyée à Jeedom]','cmdId:'+id,'action:setTargetLevel','value: '+celsius,'response:'+JSON.stringify(response));
	}).catch((err) => {
		Plateform.log('error','Erreur à l\'envoi de la consigne vers '+id, err);
	});
};

// -- buildThermostatHCAccessory
// -- Desc : Build a Matter thermostat with two setpoints from the HomeKit HeaterCooler service (thermostat HC).
// --        What it offers follows the modes configured in the plugin : heating (Chauffage or Auto), cooling (Climatisation or Auto, with its setpoint), Auto unless it's hidden
JeedomMatter.prototype.buildThermostatHCAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const matter = Plateform.api.matter;
	const offer = this.getThermostatHCOffer(Serv);
	const features = [];
	if (offer.heat) {features.push('Heating');}
	if (offer.cool) {features.push('Cooling');}
	if (offer.heat && offer.cool && offer.auto) {features.push('AutoMode');}
	const deviceType = matter.deviceTypes.Thermostat.with(matter.deviceRequirements.Thermostat.ThermostatServer.with(...features));
	const handlers = {thermostat: {
		systemModeChange: (request) => {this.setThermostatHCMode(Serv, request.systemMode);},
		occupiedHeatingSetpointChange: (request) => {this.setThermostatHCSetpoint(Serv, 'H', request.occupiedHeatingSetpoint);},
		occupiedCoolingSetpointChange: (request) => {this.setThermostatHCSetpoint(Serv, 'C', request.occupiedCoolingSetpoint);},
	}};
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, deviceType, {thermostat: this.getThermostatHCAttributes(Serv)}, handlers);
};

// -- getThermostatHCOffer
// -- Desc : what a thermostat HC can do in Matter : {heat, cool, auto}. Without a mode configured, Auto (the setpoint sent again) is what HomeKit offers too
JeedomMatter.prototype.getThermostatHCOffer = function(Serv) {
	const modes = Serv.thermoHC || {};
	const auto = !modes.hideAuto;
	const cool = !!(Serv.infos.setpointC && (modes.clim || auto));
	return {heat: !!(modes.chauf || auto || !cool), cool: cool, auto: auto};
};

// -- getThermostatHCAttributes
// -- Desc : Matter thermostat attributes of a thermostat HC, from Jeedom. Temperatures are in 0.01 °C.
// --        Matter wants the cooling limits and setpoint at or above the heating ones (no dead band between them) : they are brought back to it if Jeedom's cross
JeedomMatter.prototype.getThermostatHCAttributes = function(Serv) {
	const Plateform = this.Plateform;
	const C = Plateform.api.hap.Characteristic;
	const offer = this.getThermostatHCOffer(Serv);
	const read = (characteristic) => {
		const value = parseFloat(Plateform.getAccessoryValue({UUID: characteristic.UUID}, Serv));
		return Number.isFinite(value) ? Math.round(value * 100) : null;
	};
	const limits = (characteristic) => {
		const props = Serv.getCharacteristic(characteristic).props;
		return {min: Math.round(props.minValue * 100), max: Math.round(props.maxValue * 100)};
	};
	const clamp = (value, range) => Math.min(range.max, Math.max(range.min, value === null ? range.min : value));
	const heat = limits(C.HeatingThresholdTemperature);
	const cool = limits(C.CoolingThresholdTemperature);
	const attributes = {
		externalMeasuredIndoorTemperature: Serv.infos.temperature ? read(C.CurrentTemperature) : null,
		systemMode: this.getThermostatHCMode(Serv),
		controlSequenceOfOperation: (offer.heat && offer.cool) ? 4 : (offer.cool ? 0 : 2), // 4 = heating and cooling, 0 = cooling only, 2 = heating only
	};
	const running = Plateform.getAccessoryValue({UUID: C.CurrentHeaterCoolerState.UUID}, Serv);
	attributes.thermostatRunningState = {heat: offer.heat && running === C.CurrentHeaterCoolerState.HEATING, cool: offer.cool && running === C.CurrentHeaterCoolerState.COOLING};
	if (offer.heat && offer.cool) {
		heat.max = Math.min(heat.max, cool.max);
		cool.min = Math.max(cool.min, heat.min);
	}
	let setpointH = null;
	if (offer.heat) {
		setpointH = clamp(read(C.HeatingThresholdTemperature), heat);
		Object.assign(attributes, {occupiedHeatingSetpoint: setpointH, absMinHeatSetpointLimit: heat.min, absMaxHeatSetpointLimit: heat.max, minHeatSetpointLimit: heat.min, maxHeatSetpointLimit: heat.max});
	}
	if (offer.cool) {
		const setpointC = Math.max(clamp(read(C.CoolingThresholdTemperature), cool), (offer.auto && setpointH !== null) ? setpointH : cool.min);
		Object.assign(attributes, {occupiedCoolingSetpoint: setpointC, absMinCoolSetpointLimit: cool.min, absMaxCoolSetpointLimit: cool.max, minCoolSetpointLimit: cool.min, maxCoolSetpointLimit: cool.max});
	}
	if (offer.heat && offer.cool && offer.auto) {attributes.minSetpointDeadBand = 0;}
	return attributes;
};

// -- getThermostatHCMode
// -- Desc : Matter systemMode of a thermostat HC : 0 = off, 1 = auto, 3 = cool, 4 = heat; the closest one that it offers
JeedomMatter.prototype.getThermostatHCMode = function(Serv) {
	const Plateform = this.Plateform;
	const C = Plateform.api.hap.Characteristic;
	const offer = this.getThermostatHCOffer(Serv);
	if (Plateform.getAccessoryValue({UUID: C.Active.UUID}, Serv) !== C.Active.ACTIVE) {return MATTER_THERMO_OFF;}
	const target = Plateform.getAccessoryValue({UUID: C.TargetHeaterCoolerState.UUID}, Serv);
	if (target === C.TargetHeaterCoolerState.COOL && offer.cool) {return MATTER_THERMO_COOL;}
	if (target === C.TargetHeaterCoolerState.AUTO && offer.auto && offer.heat && offer.cool) {return MATTER_THERMO_AUTO;}
	return offer.heat ? MATTER_THERMO_HEAT : MATTER_THERMO_COOL;
};

// -- setThermostatHCMode
// -- Desc : Change the mode of a thermostat HC on behalf of a Matter controller. A mode without command in the plugin is refused : Homebridge puts the previous one back
JeedomMatter.prototype.setThermostatHCMode = function(Serv, systemMode) {
	const Plateform = this.Plateform;
	const C = Plateform.api.hap.Characteristic;
	const modes = Serv.thermoHC || {};
	const offer = this.getThermostatHCOffer(Serv);
	const both = offer.heat && offer.cool;
	let label, configured, target;
	switch (systemMode) {
		case MATTER_THERMO_OFF : label = 'Éteint'; configured = !!modes.off; break;
		case MATTER_THERMO_HEAT :
			label = 'Chauffage';
			// a thermostat that only heats has no Auto in Matter : its Jeedom Auto is what Heat means
			target = (modes.chauf || both) ? C.TargetHeaterCoolerState.HEAT : C.TargetHeaterCoolerState.AUTO;
			configured = !!modes.chauf || (!both && offer.auto);
		break;
		case MATTER_THERMO_COOL : label = 'Climatisation'; configured = !!modes.clim; target = C.TargetHeaterCoolerState.COOL; break;
		case MATTER_THERMO_AUTO : label = 'Auto'; configured = offer.auto; target = C.TargetHeaterCoolerState.AUTO; break;
	}
	if (target === C.TargetHeaterCoolerState.AUTO && !modes.auto && !Serv.actions.set_setpointH) {configured = false;} // Auto sends the setpoint again
	if (!configured) {
		throw new Error(Serv.matterDisplayName+' : mode '+(label || systemMode)+' non configuré dans le plugin (personnalisation des modes du thermostat), rien n\'est envoyé');
	}
	Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'): mode '+label);
	if (systemMode === MATTER_THERMO_OFF) {
		Plateform.setAccessoryValue(C.Active.INACTIVE, {UUID: C.Active.UUID}, Serv);
	} else {
		Plateform.setAccessoryValue(target, {UUID: C.TargetHeaterCoolerState.UUID}, Serv);
	}
	Serv.matterModePending = {mode: systemMode, until: Date.now() + 3000};
	clearTimeout(Serv.matterModeTimer);
	Serv.matterModeTimer = setTimeout(() => {this.pushThermostatState(Serv, null);}, 3100); // Jeedom's mode again if it didn't follow
};

// -- setThermostatHCSetpoint
// -- Desc : Change a setpoint on behalf of a Matter controller, rounded to 0.5 °C like HomeKit. The two setpoints often change together, each one is sent
// -- which : 'H' (heating) or 'C' (cooling)
JeedomMatter.prototype.setThermostatHCSetpoint = function(Serv, which, value) {
	const Plateform = this.Plateform;
	const action = Serv.actions['set_setpoint'+which];
	if (!action) {
		throw new Error(Serv.matterDisplayName+' : pas de commande pour la consigne de '+(which === 'H' ? 'chauffage' : 'climatisation')+' dans Jeedom, rien n\'est envoyé');
	}
	if (!Number.isFinite(Number(value))) {return;}
	const celsius = Math.round(Number(value) / 50) / 2;
	const states = Serv.matterSetpoints = Serv.matterSetpoints || {};
	const state = states[which] = states[which] || {};
	state.pending = {value: Math.round(celsius * 100), until: Date.now() + 4000};
	clearTimeout(state.timer);
	state.timer = setTimeout(() => { // while a finger moves on the setpoint : the last one
		Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'): consigne '+(which === 'H' ? 'chauffage ' : 'climatisation ')+celsius);
		Plateform.jeedomClient.executeDeviceAction(action.id, 'setTargetLevel'+which, celsius).then((response) => {
			Plateform.log('info','[Commande envoyée à Jeedom]','cmdId:'+action.id,'action:setTargetLevel'+which,'value: '+celsius,'response:'+JSON.stringify(response));
		}).catch((err) => {
			Plateform.log('error','Erreur à l\'envoi de la consigne vers '+action.id, err);
		});
		setTimeout(() => {this.pushThermostatState(Serv, null);}, 3600); // Jeedom's setpoint again if it didn't follow
	}, 500);
};

// -- pushThermostatState
// -- Desc : Push the state of a thermostat (one setpoint, or HC) to the Matter controller; no-op if Serv isn't a Matter accessory.
// --        Jeedom sends the mode then the setpoints a few ms apart : sent together after a short delay, and only what changed.
// --        What was just asked by a controller and isn't back from Jeedom yet is left alone.
JeedomMatter.prototype.pushThermostatState = function(Serv, logMessage) {
	if (!Serv.matterUUID) {return;}
	if (logMessage) {Serv.matterThermoLog = logMessage;}
	clearTimeout(Serv.matterThermoTimer);
	Serv.matterThermoTimer = setTimeout(() => {
		Serv.matterThermoPush = Promise.resolve(Serv.matterThermoPush).then(async () => {
			const attributes = Serv.thermoHC ? this.getThermostatHCAttributes(Serv) : this.getThermostatAttributes(Serv);
			const setpoints = Serv.matterSetpoints || {};
			const waiting = (pending, value) => pending && value !== pending.value && Date.now() < pending.until;
			if (setpoints.H && waiting(setpoints.H.pending, attributes.occupiedHeatingSetpoint)) {delete attributes.occupiedHeatingSetpoint;}
			if (setpoints.C && waiting(setpoints.C.pending, attributes.occupiedCoolingSetpoint)) {delete attributes.occupiedCoolingSetpoint;}
			const mode = Serv.matterModePending;
			if (mode && mode.mode !== attributes.systemMode && Date.now() < mode.until) {delete attributes.systemMode;}
			const current = await this.Plateform.api.matter.getAccessoryState(Serv.matterUUID, 'thermostat');
			const changed = Object.fromEntries(Object.entries(attributes).filter(([key, value]) => !current || !sameMatterValue(current[key], value)));
			const message = Serv.matterThermoLog;
			Serv.matterThermoLog = null;
			if (!Object.keys(changed).length) {return;}
			if (message) {
				const names = {externalMeasuredIndoorTemperature: 'température', occupiedHeatingSetpoint: 'consigne chaud', occupiedCoolingSetpoint: 'consigne froid'};
				if (!Serv.thermoHC) { // one setpoint in Jeedom : told once
					names.occupiedHeatingSetpoint = names.occupiedCoolingSetpoint = 'consigne';
					if (changed.occupiedHeatingSetpoint !== undefined) {delete names.occupiedCoolingSetpoint;}
				}
				const sent = Object.keys(names).filter((key) => changed[key] !== undefined && changed[key] !== null).map((key) => names[key]+':'+(changed[key] / 100)+'°');
				if (changed.systemMode !== undefined) {sent.push('mode:'+({0: 'arrêt', 1: 'auto', 3: 'froid', 4: 'chaud'}[changed.systemMode] || changed.systemMode));}
				if (!sent.length) {sent.push('état');}
				this.Plateform.log('info','[Commande envoyée à Matter]',message.split(' Envoi valeur:')[0]+' Envoi '+sent.join(' ')+' dans '+Serv.matterDisplayName);
			}
			await this.updateState(Serv.matterUUID, 'thermostat', changed);
		}).catch((err) => {
			this.Plateform.log('error','Erreur de MAJ Matter thermostat :',err);
		});
	}, 150);
};

// -- buildHumidityAccessory / getHumidityState / pushHumidityState
// -- Desc : Matter's relativeHumidityMeasurement.measuredValue is uint16, hundredths of a percent
JeedomMatter.prototype.buildHumidityAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const clusters = {relativeHumidityMeasurement: {measuredValue: this.getHumidityState(Serv)}};
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.HumiditySensor, clusters);
};
JeedomMatter.prototype.getHumidityState = function(Serv) {
	const percent = this.Plateform.getAccessoryValue({UUID: this.Plateform.api.hap.Characteristic.CurrentRelativeHumidity.UUID}, Serv);
	return (typeof percent === 'number') ? Math.round(percent * 100) : null;
};
JeedomMatter.prototype.pushHumidityState = function(Serv, value, logMessage) {
	if (!Serv.matterUUID) {return;}
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	this.updateState(Serv.matterUUID, 'relativeHumidityMeasurement', {measuredValue: Math.round(value * 100)}).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter relativeHumidityMeasurement :',err);
	});
};

// -- buildFanAccessory
// -- Desc : Build a Matter fan, reusing the HomeKit Fan service. Matter has a mode (off / low / medium / high) and a speed in %, both written by controllers and not tied together :
// --        both are always sent, the mode being the third of the speed.
// --        Without Action/Ventilateur Slider : off / high only, speed 0 or 100.
JeedomMatter.prototype.buildFanAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const clusters = {fanControl: Object.assign({
		fanModeSequence: Serv.actions.slider ? 0 : 5, // 0 = off/low/med/high, 5 = off/high
	}, this.getFanAttributes(Serv))};
	const handlers = {fanControl: {
		fanModeChange: (request) => {this.setFanMode(Serv, request.fanMode);},
		percentSettingChange: (request) => {
			if (request.percentSetting !== null) {this.setFanSpeed(Serv, request.percentSetting);}
		},
	}};
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.Fan, clusters, handlers);
};

// -- getFanAttributes
// -- Desc : Matter fanControl attributes from Jeedom's state. A slider with a binary state gives no speed : the last one asked for is used (100 % if none)
JeedomMatter.prototype.getFanAttributes = function(Serv) {
	const Plateform = this.Plateform;
	const Characteristic = Plateform.api.hap.Characteristic;
	const on = this.getOnOffState(Serv);
	let percent = 0;
	if (on) {
		const speed = Serv.actions.slider ? Number(Plateform.getAccessoryValue({UUID: Characteristic.RotationSpeed.UUID}, Serv)) : 100;
		percent = (speed > 0) ? Math.min(Math.round(speed), 100) : (Serv.matterLastSpeed || 100);
		Serv.matterLastSpeed = percent;
	}
	return {fanMode: this.fanModeOf(percent), percentSetting: percent, percentCurrent: percent};
};
// -- fanModeOf : 0 = off, 1 = low, 2 = medium, 3 = high
JeedomMatter.prototype.fanModeOf = function(percent) {
	return Math.ceil(Math.min(Math.max(percent, 0), 99) / 33);
};

// -- setFanSpeed / setFanMode
// -- Desc : Change the speed of a fan on behalf of a Matter controller, the same way HomeKit does (speed, then On if it is off).
// --        A controller may write the mode and the speed of the same request : the second one, that asks for what is already on its way, sends nothing.
JeedomMatter.prototype.setFanSpeed = function(Serv, percent) {
	const Plateform = this.Plateform;
	const Characteristic = Plateform.api.hap.Characteristic;
	const wanted = Serv.actions.slider ? percent : (percent > 0 ? 100 : 0);
	const asked = Serv.matterFanAsked;
	if (asked && asked.percent === wanted && Date.now() - asked.at < 1500) {return;}
	Serv.matterFanAsked = {percent: wanted, at: Date.now()};
	const wasOn = this.getOnOffState(Serv);
	Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'):'+wanted+'%');
	if (Serv.actions.slider && (wanted > 0 || !Serv.actions.off)) {
		if (wanted > 0) {Serv.matterLastSpeed = wanted;}
		Plateform.setAccessoryValue(wanted, {UUID: Characteristic.RotationSpeed.UUID}, Serv);
		if (wanted > 0 && !wasOn && Serv.actions.on) {Plateform.setAccessoryValue(true, {UUID: Characteristic.On.UUID}, Serv);}
	} else {
		Plateform.setAccessoryValue(wanted > 0, {UUID: Characteristic.On.UUID}, Serv);
	}
	clearTimeout(Serv.matterFanTimer);
	Serv.matterFanTimer = setTimeout(() => {this.pushFanState(Serv, null);}, 3000); // mode and speed together again, from Jeedom
};
JeedomMatter.prototype.setFanMode = function(Serv, mode) {
	const asked = Serv.matterFanAsked;
	if (asked && Date.now() - asked.at < 1500 && this.fanModeOf(asked.percent) === mode) {return;} // the speed of the same request
	const percents = {0: 0, 1: 33, 2: 66, 3: 100};
	this.setFanSpeed(Serv, percents[mode] !== undefined ? percents[mode] : (Serv.matterLastSpeed || 100)); // 4 = on, 5 = auto, 6 = smart : last speed
};

// -- pushFanState
// -- Desc : Push the state (mode and speed) of a fan to the Matter controller; no-op if Serv isn't a Matter accessory
JeedomMatter.prototype.pushFanState = function(Serv, logMessage) {
	if (!Serv.matterUUID) {return;}
	const attributes = this.getFanAttributes(Serv);
	if (logMessage) {
		this.Plateform.log('info','[Commande envoyée à Matter]',logMessage.split(' Envoi valeur:')[0]+' Envoi vitesse:'+attributes.percentSetting+'% dans '+Serv.matterDisplayName);
	}
	this.updateState(Serv.matterUUID, 'fanControl', attributes).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter fanControl :',err);
	});
};

// -- buildBrightnessAccessory / getBrightnessState / pushBrightnessState
JeedomMatter.prototype.buildBrightnessAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	// the range is declared in the cluster (as in the homebridge-matter wiki example) so controllers know it, and measuredValue stays inside it (toMatterIlluminance clamps to the same bounds)
	const clusters = {illuminanceMeasurement: {
		measuredValue: this.getBrightnessState(Serv),
		minMeasuredValue: MATTER_ILLUMINANCE_MIN,
		maxMeasuredValue: MATTER_ILLUMINANCE_MAX,
	}};
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.LightSensor, clusters);
};
JeedomMatter.prototype.getBrightnessState = function(Serv) {
	const lux = this.Plateform.getAccessoryValue({UUID: this.Plateform.api.hap.Characteristic.CurrentAmbientLightLevel.UUID}, Serv);
	return toMatterIlluminance(lux);
};
JeedomMatter.prototype.pushBrightnessState = function(Serv, value, logMessage) {
	const measuredValue = toMatterIlluminance(value);
	if (!Serv.matterUUID || measuredValue === null) {return;}
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	this.updateState(Serv.matterUUID, 'illuminanceMeasurement', {measuredValue: measuredValue}).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter illuminanceMeasurement :',err);
	});
};

// -- buildAirQualityAccessory
// -- Desc : Build a Matter air quality sensor from the HomeKit AirQualitySensor service (CO2, index, customizable index, PM2.5), with the levels Jeedom has.
// --        Matter and HomeKit levels go together one by one : 0 = unknown, 1 = good / excellent, 2 = fair / good, 3 = moderate / fair, 4 = poor / inferior, 5 = very poor / poor
JeedomMatter.prototype.buildAirQualityAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const clusters = Object.assign({airQuality: {airQuality: this.getAirQualityState(Serv)}}, this.getAirQualityLevels(Serv));
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.AirQualitySensor, clusters);
};
JeedomMatter.prototype.getAirQualityState = function(Serv) {
	const value = Number(this.Plateform.getAccessoryValue({UUID: this.Plateform.api.hap.Characteristic.AirQuality.UUID}, Serv));
	return (value >= 1 && value <= 5) ? value : 0;
};

// -- getAirQualityLevels
// -- Desc : Matter concentration clusters of an air quality service : {cluster: attributes}. Units : 0 = ppm, 4 = µg/m3
JeedomMatter.prototype.getAirQualityLevels = function(Serv) {
	const Characteristic = this.Plateform.api.hap.Characteristic;
	const level = (characteristic, unit) => {
		const value = Number(this.Plateform.getAccessoryValue({UUID: characteristic.UUID}, Serv));
		return {
			measuredValue: Number.isFinite(value) ? Math.max(value, 0) : null,
			minMeasuredValue: null,
			maxMeasuredValue: null,
			measurementUnit: unit,
			measurementMedium: 0, // air
		};
	};
	const clusters = {};
	if (Serv.infos.CO2 && Serv.infos.CO2.subType == 'numeric') {clusters.carbonDioxideConcentrationMeasurement = level(Characteristic.CarbonDioxideLevel, 0);}
	if (Serv.infos.PM25) {clusters.pm25ConcentrationMeasurement = level(Characteristic.PM2_5Density, 4);}
	return clusters;
};

// -- pushAirQualityState
// -- Desc : Push the air quality and the levels of a service to the Matter controller; no-op if Serv isn't a Matter accessory
JeedomMatter.prototype.pushAirQualityState = function(Serv, logMessage) {
	if (!Serv.matterUUID) {return;}
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	const states = {airQuality: {airQuality: this.getAirQualityState(Serv)}};
	for (const [cluster, attributes] of Object.entries(this.getAirQualityLevels(Serv))) {states[cluster] = {measuredValue: attributes.measuredValue};}
	for (const [cluster, attributes] of Object.entries(states)) {
		this.updateState(Serv.matterUUID, cluster, attributes).catch((err) => {
			this.Plateform.log('error','Erreur de MAJ Matter '+cluster+' :',err);
		});
	}
};

// -- buildSmokeAccessory / getSmokeState / pushSmokeState
JeedomMatter.prototype.buildSmokeAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const smokeState = this.getSmokeState(Serv);
	const clusters = {smokeCoAlarm: {smokeState: smokeState, expressedState: smokeState ? 1 : 0}}; // expressedState : what the alarm is sounding for, 0 = nothing, 1 = smoke, 2 = CO
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.SmokeSensor, clusters);
};
JeedomMatter.prototype.getSmokeState = function(Serv) {
	const Plateform = this.Plateform;
	const val = Plateform.getAccessoryValue({UUID: Plateform.api.hap.Characteristic.SmokeDetected.UUID}, Serv);
	// 0 = Normal, 2 = Critical (Matter AlarmState enum)
	return (val === Plateform.api.hap.Characteristic.SmokeDetected.SMOKE_DETECTED) ? 2 : 0;
};
JeedomMatter.prototype.pushSmokeState = function(Serv, value, logMessage) {
	if (!Serv.matterUUID) {return;}
	const smokeStateValue = (value === this.Plateform.api.hap.Characteristic.SmokeDetected.SMOKE_DETECTED) ? 2 : 0;
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	this.updateState(Serv.matterUUID, 'smokeCoAlarm', {smokeState: smokeStateValue, expressedState: smokeStateValue ? 1 : 0}).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter smokeCoAlarm :',err);
	});
};

// -- buildCOAccessory / getCOState / getCOLevelAttributes / pushCOState / pushCOLevelState
// -- Desc : Carbon monoxide sensor : the CO side of Matter's smoke / CO alarm, and the level in ppm when Jeedom has one
JeedomMatter.prototype.buildCOAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const coState = this.getCOState(Serv);
	const clusters = {smokeCoAlarm: {coState: coState, expressedState: coState ? 2 : 0}};
	if (Serv.infos.CO) {clusters.carbonMonoxideConcentrationMeasurement = this.getCOLevelAttributes(Serv);}
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.SmokeSensor, clusters);
};
JeedomMatter.prototype.getCOState = function(Serv) {
	const Characteristic = this.Plateform.api.hap.Characteristic;
	const val = this.Plateform.getAccessoryValue({UUID: Characteristic.CarbonMonoxideDetected.UUID}, Serv);
	// 0 = Normal, 2 = Critical (Matter AlarmState enum)
	return (val === Characteristic.CarbonMonoxideDetected.CO_LEVELS_ABNORMAL) ? 2 : 0;
};
JeedomMatter.prototype.getCOLevelAttributes = function(Serv) {
	const ppm = Number(this.Plateform.getAccessoryValue({UUID: this.Plateform.api.hap.Characteristic.CarbonMonoxideLevel.UUID}, Serv));
	return {
		measuredValue: Number.isFinite(ppm) ? Math.max(ppm, 0) : null,
		minMeasuredValue: null,
		maxMeasuredValue: null,
		measurementUnit: 0, // ppm
		measurementMedium: 0, // air
	};
};
JeedomMatter.prototype.pushCOState = function(Serv, value, logMessage) {
	if (!Serv.matterUUID) {return;}
	const coState = (value === this.Plateform.api.hap.Characteristic.CarbonMonoxideDetected.CO_LEVELS_ABNORMAL) ? 2 : 0;
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	this.updateState(Serv.matterUUID, 'smokeCoAlarm', {coState: coState, expressedState: coState ? 2 : 0}).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter smokeCoAlarm (CO) :',err);
	});
};
JeedomMatter.prototype.pushCOLevelState = function(Serv, logMessage) {
	if (!Serv.matterUUID || !Serv.infos.CO) {return;}
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	this.updateState(Serv.matterUUID, 'carbonMonoxideConcentrationMeasurement', {measuredValue: this.getCOLevelAttributes(Serv).measuredValue}).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter carbonMonoxideConcentrationMeasurement :',err);
	});
};

// -- buildLeakAccessory / getLeakState / pushLeakState
JeedomMatter.prototype.buildLeakAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const clusters = {booleanState: {stateValue: this.getLeakState(Serv)}};
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.LeakSensor, clusters);
};
JeedomMatter.prototype.getLeakState = function(Serv) {
	const Plateform = this.Plateform;
	const val = Plateform.getAccessoryValue({UUID: Plateform.api.hap.Characteristic.LeakDetected.UUID}, Serv);
	return val === Plateform.api.hap.Characteristic.LeakDetected.LEAK_DETECTED;
};
JeedomMatter.prototype.pushLeakState = function(Serv, value, logMessage) {
	if (!Serv.matterUUID) {return;}
	const leaked = (value === this.Plateform.api.hap.Characteristic.LeakDetected.LEAK_DETECTED);
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	this.updateState(Serv.matterUUID, 'booleanState', {stateValue: leaked}).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter booleanState (leak) :',err);
	});
};

// -- buildClosureAccessory
// -- Desc : Build a Matter closure from the HomeKit GarageDoorOpener (garage, gate) or Window (motorized window) service.
// --        A closure is opened or closed; in between it's only "partially opened" (Homebridge has no percentage for it), so a window can't be sent to a position.
// --        Controllers may not know this recent type (Apple Home doesn't show it) : HomeKit keeps its own accessory.
JeedomMatter.prototype.buildClosureAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const isWindow = (Serv.UUID === Plateform.api.hap.Service.Window.UUID);
	const isGate = (Serv.infos.state.generic_type === 'BARRIER_STATE');
	const clusters = {
		closureControl: this.getClosureAttributes(Serv),
		descriptor: {tagList: [{mfgCode: null, namespaceId: 0x44, tag: isWindow ? 1 : (isGate ? 4 : 5)}]}, // what it is : 1 = window, 4 = gate, 5 = garage door
	};
	const handlers = {closureControl: {
		moveTo: (request) => {this.setClosure(Serv, request.position);},
		stop: () => {
			throw new Error(Serv.matterDisplayName+' : pas de commande d\'arrêt dans Jeedom, rien n\'est envoyé');
		},
	}};
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.Closure, clusters, handlers);
};

// -- getClosureAttributes
// -- Desc : Matter closureControl attributes. position : 0 = fully closed, 1 = fully opened, 2 = partially opened; target : 0 = closed, 1 = opened; mainState : 0 = stopped, 1 = moving.
// --        Jeedom may know that it's moving (OPENING / CLOSING values of a garage, position of a window); otherwise it's moving from the command until its state arrives (CLOSURE_MOVE_MS at most)
JeedomMatter.prototype.getClosureAttributes = function(Serv) {
	const Plateform = this.Plateform;
	const hap = Plateform.api.hap;
	const Characteristic = hap.Characteristic;
	let position = null; // unknown
	let target = null;
	let moving = false;
	if (Serv.UUID === hap.Service.Window.UUID) {
		const percent = Number(Plateform.getAccessoryValue({UUID: Characteristic.CurrentPosition.UUID}, Serv));
		if (Number.isFinite(percent)) {
			position = (percent <= 0) ? 0 : (percent >= 100 ? 1 : 2);
			target = (position === 2) ? null : position;
		}
	} else {
		const states = Characteristic.CurrentDoorState;
		switch (Plateform.getAccessoryValue({UUID: Characteristic.CurrentDoorState.UUID}, Serv)) {
			case states.OPEN : position = 1; target = 1; break;
			case states.CLOSED : position = 0; target = 0; break;
			case states.OPENING : position = 2; target = 1; moving = true; break;
			case states.CLOSING : position = 2; target = 0; moving = true; break;
			case states.STOPPED : position = 2; break;
		}
	}
	const asked = Serv.matterClosureAsked;
	if (asked && !moving) {
		if (position === asked.target || Date.now() > asked.until) {
			Serv.matterClosureAsked = null;
		} else {
			target = asked.target;
			moving = true;
		}
	}
	return {
		mainState: moving ? 1 : 0,
		overallCurrentState: {position: position, secureState: position === null ? null : position === 0},
		overallTargetState: {position: target},
	};
};

// -- setClosure
// -- Desc : Open / close on behalf of a Matter controller, the same way HomeKit does (a toggle command isn't sent when it's already there)
JeedomMatter.prototype.setClosure = function(Serv, target) {
	const Plateform = this.Plateform;
	const hap = Plateform.api.hap;
	const Characteristic = hap.Characteristic;
	if (target !== 0 && target !== 1) {return;} // other positions aren't offered; only a speed or a latch : nothing to do
	Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'):'+(target ? 'ouvrir' : 'fermer'));
	if (Serv.UUID === hap.Service.Window.UUID) {
		if (!Serv.actions.slider && !(Serv.actions.up && Serv.actions.down)) {
			throw new Error(Serv.matterDisplayName+' : pas de commande pour bouger la fenêtre dans Jeedom, rien n\'est envoyé');
		}
		Plateform.setAccessoryValue(target ? 100 : 0, {UUID: Characteristic.TargetPosition.UUID}, Serv);
	} else {
		if (!Serv.actions.toggle && !(target ? Serv.actions.on : Serv.actions.off)) {
			throw new Error(Serv.matterDisplayName+' : pas de commande pour '+(target ? 'ouvrir' : 'fermer')+' dans Jeedom, rien n\'est envoyé');
		}
		Plateform.setAccessoryValue(target ? Characteristic.TargetDoorState.OPEN : Characteristic.TargetDoorState.CLOSED, {UUID: Characteristic.TargetDoorState.UUID}, Serv);
	}
	Serv.matterClosureAsked = {target: target, until: Date.now() + CLOSURE_MOVE_MS};
	clearTimeout(Serv.matterClosureTimer);
	setTimeout(() => {this.pushClosureState(Serv, null);}, 200); // Homebridge shows it as already there : back to the real state, moving
	Serv.matterClosureTimer = setTimeout(() => {this.pushClosureState(Serv, null);}, CLOSURE_MOVE_MS + 100); // it didn't arrive : Jeedom's state
};

// -- pushClosureState
// -- Desc : Push the state of a garage door / gate / window to the Matter controller; no-op if Serv isn't a Matter accessory
JeedomMatter.prototype.pushClosureState = function(Serv, logMessage) {
	if (!Serv.matterUUID) {return;}
	const attributes = this.getClosureAttributes(Serv);
	if (logMessage) {
		const position = attributes.overallCurrentState.position;
		const sent = (position === null ? 'inconnu' : ['fermé','ouvert','entrouvert'][position])+(attributes.mainState === 1 ? ' (en mouvement)' : '');
		this.Plateform.log('info','[Commande envoyée à Matter]',logMessage.split(' Envoi valeur:')[0]+' Envoi état:'+sent+' dans '+Serv.matterDisplayName);
	}
	this.updateState(Serv.matterUUID, 'closureControl', attributes).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter closureControl :',err);
	});
};

// -- getLightKind
// -- Desc : Which Matter light a HomeKit Lightbulb service becomes, from what Jeedom can do with it (an info alone, without its action, isn't enough) :
// --        'onoff'    : no Action/Lumière Slider (a brightness info without slider stays on/off : Matter can't show a read-only level),
// --        'dimmable' : slider, without color nor color temperature,
// --        'ct'       : slider + color temperature (info and action), without color,
// --        'color'    : slider + color (info and action), with or without color temperature.
// --        Without slider, color and color temperature are not exposed (every Matter color light needs a level).
JeedomMatter.prototype.getLightKind = function(Serv) {
	if (!Serv.actions.slider) {return 'onoff';}
	if (Serv.infos.color && Serv.actions.setcolor) {return 'color';}
	if (Serv.infos.color_temp && Serv.actions.setcolor_temp) {return 'ct';}
	return 'dimmable';
};

// -- buildLightAccessory
// -- Desc : Build a Matter light accessory descriptor (OnOffLight, DimmableLight, ColorTemperatureLight or ExtendedColorLight), reusing the HomeKit Lightbulb service
// -- Params --
// -- eqLogic : the jeedom eqLogic
// -- Serv : the HomeKit Lightbulb controlService
// -- displayName : name to give to the Matter accessory
// -- Return : the Matter accessory descriptor
JeedomMatter.prototype.buildLightAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const kind = this.getLightKind(Serv);
	const clusters = {onOff: {onOff: this.getOnOffState(Serv)}};
	const handlers = {
		onOff: this.onOffHandlers(
			() => {this.setLightOnOff(Serv, true);},
			() => {this.setLightOnOff(Serv, false);},
		),
	};
	let deviceType = Plateform.api.matter.deviceTypes.OnOffLight;
	if (kind != 'onoff') { // every other Matter light has a level
		deviceType = Plateform.api.matter.deviceTypes.DimmableLight;
		Serv.matterHasLevel = true;
		const bright = this.getLightBrightState(Serv);
		if (bright > 0) {Serv.matterLastBright = bright;}
		Serv.matterLevelUnknown = !Serv.matterLastBright; // light off since the start : its level is a guess (100 %), the cached one is kept after a restart (refreshAccessory)
		clusters.levelControl = {
			currentLevel: percentToMatterLevel(Serv.matterLastBright || 100),
			minLevel: MATTER_LEVEL_MIN,
			maxLevel: MATTER_LEVEL_MAX,
		};
		handlers.levelControl = {
			moveToLevel: (request) => {this.setLightLevel(Serv, request ? request.level : null, false);},
			moveToLevelWithOnOff: (request) => {this.setLightLevel(Serv, request ? request.level : null, true);},
			step: (request) => {this.stepLightLevel(Serv, request);},
		};
		if (!this.optionalHandlers) { // before Homebridge 2.5.1 : continuous dimming (button held) needs handlers, matter.js moves its own level and Jeedom isn't told
			handlers.levelControl.move = () => {};
			handlers.levelControl.stop = () => {};
		} // 2.5.1+ : without them, Homebridge calls moveToLevel with the level the move goes to
	}
	if (kind == 'ct' || kind == 'color') { // both have a color temperature (Matter's color light always has one : emulated in RGB without Action/Lumière Température Couleur)
		Serv.matterHasCt = true;
		Serv.matterHasColor = (kind == 'color');
		Serv.matterCtEmulated = Serv.matterHasColor && !(Serv.infos.color_temp && Serv.actions.setcolor_temp);
		const range = Serv.matterCtEmulated ? {min: EMULATED_CT_MIN, max: EMULATED_CT_MAX} : this.getLightCtRange(Serv);
		Serv.matterCtRange = range;
		const mireds = Serv.matterCtEmulated ? null : this.getLightCtState(Serv);
		Serv.matterCtUnknown = (mireds === null); // emulated, or no value in Jeedom : the color temperature below is a default (not sent again by refreshAccessory)
		const defaultMireds = Serv.matterHasColor ? EMULATED_CT_DEFAULT : Math.round((range.min + range.max) / 2);
		const mode = Serv.matterHasColor ? this.getLightColorMode(Serv) : MATTER_COLOR_MODE_CT;
		clusters.colorControl = {
			colorMode: mode,
			enhancedColorMode: mode,
			colorTemperatureMireds: clampMireds(mireds === null ? defaultMireds : mireds, range),
			colorTempPhysicalMinMireds: range.min,
			colorTempPhysicalMaxMireds: range.max,
			coupleColorTempToLevelMinMireds: range.min,
		};
		// a handler per feature : Homebridge picks HueSaturation / Xy / ColorTemperature from them
		handlers.colorControl = {
			moveToColorTemperatureLogic: (request) => {this.setLightCt(Serv, request ? request.colorTemperatureMireds : null);},
		};
	}
	if (kind == 'ct') {
		deviceType = Plateform.api.matter.deviceTypes.ColorTemperatureLight;
	}
	if (kind == 'color') {
		deviceType = Plateform.api.matter.deviceTypes.ExtendedColorLight;
		const color = this.getLightColorAttributes(Serv);
		Serv.matterColorUnknown = !color; // no color in Jeedom : the one below is a default (not sent again by refreshAccessory)
		Object.assign(clusters.colorControl, color || {currentHue: 0, currentSaturation: 0, currentX: D65_X, currentY: D65_Y});
		Object.assign(handlers.colorControl, {
			moveToHueAndSaturationLogic: (request) => {
				if (!request) {return;}
				this.setLightHs(Serv, matterHueToDegrees(request.hue, false), matterSatToPercent(request.saturation));
			},
			// matter.js moveToHueAndSaturation also calls the two below : the color sent to Jeedom is debounced (syncColorCharacteristics) so it's sent once
			moveToHueLogic: (request) => {
				if (!request) {return;}
				this.setLightHs(Serv, matterHueToDegrees(request.targetHue, request.isEnhancedHue), null);
			},
			moveToSaturationLogic: (request) => {
				if (!request) {return;}
				this.setLightHs(Serv, null, matterSatToPercent(request.targetSaturation));
			},
			moveToColorLogic: (request) => {
				if (!request) {return;}
				const hs = rgbToHs(xyToRgb(request.targetX / 65536, request.targetY / 65536));
				this.setLightHs(Serv, hs.h, hs.s);
			},
		});
	}
	if (!this.rebuilding) {Plateform.log('|info','Lumière Matter :',{onoff: 'on/off', dimmable: 'variateur', ct: 'température couleur', color: 'couleur'+(Serv.matterCtEmulated ? ' (température couleur émulée en RGB)' : ' + température couleur')}[kind]);}
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, deviceType, clusters, handlers);
};

// -- buildSpeakerAccessory
// -- Desc : Build a Matter speaker from the HomeKit Speaker service : onOff is the sound (off = muted), the level is the volume (0-254 for 0-100 %).
// --        Controllers may not know this type (Apple Home doesn't show it) : HomeKit keeps its own accessory.
JeedomMatter.prototype.buildSpeakerAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const state = this.getSpeakerState(Serv);
	const clusters = {
		onOff: {onOff: state.sound},
		levelControl: {currentLevel: state.level, minLevel: 0, maxLevel: MATTER_LEVEL_MAX},
	};
	const setLevel = (request) => {
		if (request && Number.isFinite(Number(request.level))) {this.setSpeakerVolume(Serv, Math.round(Number(request.level) / MATTER_LEVEL_MAX * 100));}
	};
	const handlers = {
		onOff: this.onOffHandlers(
			() => {this.setSpeakerSound(Serv, true);},
			() => {this.setSpeakerSound(Serv, false);},
		),
		levelControl: {moveToLevel: setLevel, moveToLevelWithOnOff: setLevel},
	};
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.Speaker, clusters, handlers);
};
// -- getSpeakerState : {sound : not muted (from Info/Haut-Parleur Mute, else a volume of 0), level : volume in Matter's 0-254}
JeedomMatter.prototype.getSpeakerState = function(Serv) {
	const volume = Number(this.Plateform.getAccessoryValue({UUID: this.Plateform.api.hap.Characteristic.Volume.UUID}, Serv));
	const mute = Serv.infos.mute ? (this.Plateform.jeedomClient.getDeviceCmdFromCache(Serv.eqID) || []).find((cmd) => cmd.id == Serv.infos.mute.id) : null;
	if (volume > 0) {Serv.matterLastVolume = volume;}
	return {
		sound: mute ? !toBool(mute.currentValue) : volume !== 0,
		level: Number.isFinite(volume) ? Math.round(Math.min(Math.max(volume, 0), 100) / 100 * MATTER_LEVEL_MAX) : 0,
	};
};

// -- setSpeakerSound / setSpeakerVolume
// -- Desc : Mute / unmute and volume on behalf of a Matter controller; refused when Jeedom has no command for it.
// --        Mute : its own command, else the toggle, else a volume of 0 (and back to the last volume)
JeedomMatter.prototype.setSpeakerSound = function(Serv, sound) {
	const Plateform = this.Plateform;
	const actions = Serv.actions;
	const muteCmd = (sound ? actions.mute_off : actions.mute_on) || actions.mute_toggle;
	if (!muteCmd && !actions.set_volume) {
		throw new Error(Serv.matterDisplayName+' : pas de commande pour '+(sound ? 'remettre' : 'couper')+' le son dans Jeedom, rien n\'est envoyé');
	}
	if (this.getSpeakerState(Serv).sound === sound) {return;} // a toggle would do the opposite
	Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'): son '+(sound ? 'remis' : 'coupé'));
	if (!muteCmd) {
		Plateform.command('setValue', sound ? (Serv.matterLastVolume || 10) : 0, Serv);
		return;
	}
	Plateform.jeedomClient.executeDeviceAction(muteCmd.id, sound ? 'Unmute' : 'Mute', null).then((response) => {
		Plateform.log('info','[Commande envoyée à Jeedom]','cmdId:'+muteCmd.id,'action:'+(sound ? 'Unmute' : 'Mute'),'response:'+JSON.stringify(response));
	}).catch((err) => {
		Plateform.log('error','Erreur à l\'envoi de la commande de son vers '+muteCmd.id, err);
	});
};
JeedomMatter.prototype.setSpeakerVolume = function(Serv, percent) {
	if (!Serv.actions.set_volume) {
		throw new Error(Serv.matterDisplayName+' : pas de type générique "Action/Haut-Parleur Volume", rien n\'est envoyé');
	}
	this.Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'): volume '+percent+'%');
	this.Plateform.command('setValue', percent, Serv);
};

// -- pushSpeakerState
// -- Desc : Push the volume and the mute state of a speaker to the Matter controller; no-op if Serv isn't a Matter accessory
JeedomMatter.prototype.pushSpeakerState = function(Serv, logMessage) {
	if (!Serv.matterUUID) {return;}
	const state = this.getSpeakerState(Serv);
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage.split(' Envoi valeur:')[0]+' Envoi volume:'+Math.round(state.level / 2.54)+'% '+(state.sound ? 'son actif' : 'son coupé')+' dans '+Serv.matterDisplayName);
	for (const [cluster, attributes] of Object.entries({onOff: {onOff: state.sound}, levelControl: {currentLevel: state.level}})) {
		this.updateState(Serv.matterUUID, cluster, attributes).catch((err) => {
			this.Plateform.log('error','Erreur de MAJ Matter '+cluster+' (haut-parleur) :',err);
		});
	}
};

// -- getLightCtRange
// -- Desc : Color temperature range (mireds) of a light : the one of its HomeKit ColorTemperature characteristic (from the min/max of Action/Lumière Température Couleur,
// --        converted from Kelvin if needed, HomeKit's 140-500 by default), within what Matter accepts (1-65279)
JeedomMatter.prototype.getLightCtRange = function(Serv) {
	let props;
	try {props = Serv.getCharacteristic(this.Plateform.api.hap.Characteristic.ColorTemperature).props || {};}
	catch {props = {};}
	const min = Math.max(1, Math.round(Number(props.minValue)));
	const max = Math.min(MATTER_MIREDS_MAX, Math.round(Number(props.maxValue)));
	if (!Number.isFinite(min) || !Number.isFinite(max) || min >= max) {return {min: 140, max: 500};}
	return {min, max};
};

// -- getLightCtState
// -- Desc : Read the current color temperature of a light in mireds (Kelvin already converted by getAccessoryValue), or null
JeedomMatter.prototype.getLightCtState = function(Serv) {
	const mireds = this.Plateform.getAccessoryValue({UUID: this.Plateform.api.hap.Characteristic.ColorTemperature.UUID}, Serv);
	return (typeof mireds === 'number' && Number.isFinite(mireds) && mireds > 0) ? mireds : null;
};

// -- setLightCt
// -- Desc : Change the color temperature (mireds) of a light on behalf of a Matter controller, the same way HomeKit does (Kelvin conversion included)
JeedomMatter.prototype.setLightCt = function(Serv, mireds) {
	const Plateform = this.Plateform;
	if (!Number.isFinite(Number(mireds)) || Number(mireds) <= 0) {return;}
	const value = clampMireds(Number(mireds), Serv.matterCtRange);
	Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'):'+value+' mireds'+(Serv.matterCtEmulated ? ' (émulé en RGB)' : ''));
	Serv.matterModeKept = {mode: MATTER_COLOR_MODE_CT, at: Date.now()};
	if (Serv.matterCtEmulated) {
		// no color temperature action : the white of that temperature is sent as a color
		const hs = rgbToHs(miredsToRgb(value));
		this.setLightHs(Serv, hs.h, hs.s, true);
		return;
	}
	Plateform.setAccessoryValue(value, {UUID: Plateform.api.hap.Characteristic.ColorTemperature.UUID}, Serv);
};

// -- updateLightState
// -- Desc : Update a cluster of a Matter light, the error being logged
JeedomMatter.prototype.updateLightState = function(Serv, cluster, attributes) {
	this.updateState(Serv.matterUUID, cluster, attributes).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter '+cluster+' :',err);
	});
};

// -- setLightHs
// -- Desc : Change the color of a light on behalf of a Matter controller, the same way HomeKit does (Hue / Saturation, sent to Action/Lumière Couleur in RGB once both are known)
// -- Params --
// -- hue : 0-360 degrees, or null to keep the current one
// -- saturation : 0-100 %, or null to keep the current one
// -- silent : true when called by setLightCt (already logged)
JeedomMatter.prototype.setLightHs = function(Serv, hue, saturation, silent) {
	const Plateform = this.Plateform;
	const Characteristic = Plateform.api.hap.Characteristic;
	if (hue !== null && !Number.isFinite(hue)) {hue = null;}
	if (saturation !== null && !Number.isFinite(saturation)) {saturation = null;}
	if (hue === null && saturation === null) {return;}
	if (!silent) {
		Serv.matterModeKept = {mode: MATTER_COLOR_MODE_HS, at: Date.now()};
		Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'):'+(hue !== null ? 'teinte '+Math.round(hue)+'° ' : '')+(saturation !== null ? 'saturation '+Math.round(saturation)+'%' : ''));
	}
	if (hue !== null) {Plateform.setAccessoryValue(Math.round(hue), {UUID: Characteristic.Hue.UUID}, Serv);}
	if (saturation !== null) {Plateform.setAccessoryValue(Math.round(saturation), {UUID: Characteristic.Saturation.UUID}, Serv);}
};

// -- getLightHsState
// -- Desc : Read the current color of a light (Info/Lumière Couleur) as hue (0-360) / saturation (0-100), or null when it has none
JeedomMatter.prototype.getLightHsState = function(Serv) {
	const Characteristic = this.Plateform.api.hap.Characteristic;
	const h = this.Plateform.getAccessoryValue({UUID: Characteristic.Hue.UUID}, Serv);
	const s = this.Plateform.getAccessoryValue({UUID: Characteristic.Saturation.UUID}, Serv);
	return (Number.isFinite(h) && Number.isFinite(s)) ? {h, s} : null;
};

// -- getLightColorAttributes
// -- Desc : Matter colorControl hue/saturation and xy attributes of the current color of a light (Info/Lumière Couleur), or null when it has none
JeedomMatter.prototype.getLightColorAttributes = function(Serv) {
	const hs = this.getLightHsState(Serv);
	if (!hs) {return null;}
	const xy = rgbToXy(hsToRgb(hs.h, hs.s));
	return {
		currentHue: Math.min(254, Math.max(0, Math.round(hs.h * 254 / 360))),
		currentSaturation: Math.min(254, Math.max(0, Math.round(hs.s * 254 / 100))),
		currentX: Math.min(MATTER_XY_MAX, Math.max(0, Math.round(xy.x * 65536))),
		currentY: Math.min(MATTER_XY_MAX, Math.max(0, Math.round(xy.y * 65536))),
	};
};

// -- getLightColorMode
// -- Desc : Matter color mode (HS or CT) of a color light, from what Jeedom reports. A light reports both its color and its color temperature (in color mode,
// --        Zigbee2MQTT still reports a color temperature, and in white mode the RGB of that white), so the info that changed doesn't tell the mode :
// --        - just after a Matter command (COLOR_MODE_KEEP_MS) : the mode of that command;
// --        - CT emulated in RGB : always HS (the emulated temperature isn't reported back);
// --        - otherwise : CT if the color is the white of the reported color temperature, HS if not
JeedomMatter.prototype.getLightColorMode = function(Serv) {
	if (Serv.matterModeKept && Date.now() - Serv.matterModeKept.at < COLOR_MODE_KEEP_MS) {return Serv.matterModeKept.mode;}
	if (Serv.matterCtEmulated) {return MATTER_COLOR_MODE_HS;}
	const mireds = this.getLightCtState(Serv);
	if (mireds === null) {return MATTER_COLOR_MODE_HS;}
	const hs = this.getLightHsState(Serv);
	if (!hs) {return MATTER_COLOR_MODE_CT;}
	return isWhiteOf(hs, mireds) ? MATTER_COLOR_MODE_CT : MATTER_COLOR_MODE_HS;
};

// -- pushLightColorState
// -- Desc : Push a color change coming from Jeedom (Info/Lumière Couleur, seen through the HomeKit Hue characteristic) to the Matter controller, with the color mode of getLightColorMode;
// --        no-op if Serv isn't a Matter color light.
// --        Only the attributes of the current mode are sent : Apple Home shows the last color attribute changed (colorTemperatureMireds or hue/saturation) whatever colorMode says,
// --        so in CT mode the color (the RGB of the white) only sends the mode
JeedomMatter.prototype.pushLightColorState = function(Serv, logMessage) {
	if (!Serv.matterUUID || !Serv.matterHasColor) {return;}
	const mode = this.getLightColorMode(Serv);
	const attributes = (mode == MATTER_COLOR_MODE_HS) ? this.getLightColorAttributes(Serv) : {};
	if (!attributes) {return;}
	attributes.colorMode = mode;
	attributes.enhancedColorMode = mode;
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	this.updateLightState(Serv, 'colorControl', attributes);
};

// -- pushLightCtState
// -- Desc : Push a color temperature change (mireds) coming from Jeedom to the Matter controller; no-op if Serv isn't a Matter light with color temperature
JeedomMatter.prototype.pushLightCtState = function(Serv, mireds, logMessage) {
	if (!Serv.matterUUID || !Serv.matterHasCt) {return;}
	if (typeof mireds !== 'number' || !Number.isFinite(mireds) || mireds <= 0) {return;}
	// a color light reports its color temperature in color mode too : its mode comes from getLightColorMode,
	// and in color mode only the mode is sent (see pushLightColorState : a new colorTemperatureMireds makes Apple Home show a white)
	const mode = Serv.matterHasColor ? this.getLightColorMode(Serv) : MATTER_COLOR_MODE_CT;
	const attributes = {colorMode: mode, enhancedColorMode: mode};
	if (mode == MATTER_COLOR_MODE_CT) {attributes.colorTemperatureMireds = clampMireds(mireds, Serv.matterCtRange);}
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	this.updateLightState(Serv, 'colorControl', attributes);
};

// -- getLightBrightState
// -- Desc : Read the current brightness (0-100 %) of a light, as seen by Jeedom, or null
JeedomMatter.prototype.getLightBrightState = function(Serv) {
	const percent = this.Plateform.getAccessoryValue({UUID: this.Plateform.api.hap.Characteristic.Brightness.UUID}, Serv);
	return (typeof percent === 'number' && Number.isFinite(percent)) ? percent : null;
};

// -- setLightOnOff
// -- Desc : Turn a light on/off on behalf of a Matter controller, the same way HomeKit does (setAccessoryValue),
// --        except a light without Action/Lumière ON but with a slider : it's turned on at its last known brightness (100 % if none) instead of the maximum
JeedomMatter.prototype.setLightOnOff = function(Serv, value) {
	const Plateform = this.Plateform;
	const Characteristic = Plateform.api.hap.Characteristic;
	Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'):'+value);
	if (value && !Serv.actions.on && Serv.actions.slider) {
		Plateform.setAccessoryValue(Serv.matterLastBright || 100, {UUID: Characteristic.Brightness.UUID}, Serv);
		return;
	}
	Plateform.setAccessoryValue(value, {UUID: Characteristic.On.UUID}, Serv);
};

// -- setLightLevel
// -- Desc : Change the brightness of a light on behalf of a Matter controller (levelControl moveToLevel / moveToLevelWithOnOff)
// -- Params --
// -- level : Matter level 1..254
// -- withOnOff : moveToLevelWithOnOff : the minimum level turns the light off, and a light that is off is turned on.
// --             Like HomeKit (brightness, then On), the Action/Lumière ON is sent after the brightness only if the light is off (the eqLogic options "On after brightness" / "ignore On" keep working).
JeedomMatter.prototype.setLightLevel = function(Serv, level, withOnOff) {
	const Plateform = this.Plateform;
	const Characteristic = Plateform.api.hap.Characteristic;
	const percent = matterLevelToPercent(level);
	if (percent === null) {return;}
	if (withOnOff && level <= MATTER_LEVEL_MIN) {
		this.setLightOnOff(Serv, false);
		return;
	}
	const wasOff = withOnOff && !this.getOnOffState(Serv);
	Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'):'+percent+'%');
	Serv.matterLastBright = percent;
	Plateform.setAccessoryValue(percent, {UUID: Characteristic.Brightness.UUID}, Serv);
	if (wasOff && Serv.actions.on) {
		Plateform.setAccessoryValue(true, {UUID: Characteristic.On.UUID}, Serv);
	}
};

// -- stepLightLevel
// -- Desc : levelControl step (e.g. "increase the brightness") : stepMode 0 = up, 1 = down, stepSize in Matter levels, from the brightness known by Jeedom
JeedomMatter.prototype.stepLightLevel = function(Serv, request) {
	if (!request || !Number.isFinite(Number(request.stepSize))) {return;}
	const current = percentToMatterLevel(Serv.matterLastBright || this.getLightBrightState(Serv) || 0);
	if (current === null) {return;}
	const delta = (request.stepMode == 1 ? -1 : 1) * Number(request.stepSize);
	this.setLightLevel(Serv, Math.min(MATTER_LEVEL_MAX, Math.max(MATTER_LEVEL_MIN, current + delta)), false);
};

// -- pushLightLevelState
// -- Desc : Push a brightness change (0-100 %) coming from Jeedom to the Matter controller; no-op if Serv isn't a dimmable Matter light.
// --        0 % isn't sent (the light is off, onOff carries it) so the level is kept for the next "on"
JeedomMatter.prototype.pushLightLevelState = function(Serv, percent, logMessage) {
	if (!Serv.matterUUID || !Serv.matterHasLevel) {return;}
	if (typeof percent !== 'number' || !(percent > 0)) {return;}
	Serv.matterLastBright = percent;
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+Serv.matterDisplayName);
	this.updateLightState(Serv, 'levelControl', {currentLevel: percentToMatterLevel(percent)});
};

// -- buildCoveringAccessory
// -- Desc : Build a Matter window covering, reusing the HomeKit WindowCovering service.
// --        Matter counts the other way round : 0 = fully open, 10000 = fully closed (HomeKit : 100 % = open).
// --        A flap with a binary state is also declared with its position (0 or 100 %), like in HomeKit, so controllers show whether it's open or closed.
// --        The tilt is added with Action/Volet Slider Inclinaison (horizontal first : Matter has only one tilt).
JeedomMatter.prototype.buildCoveringAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const Characteristic = Plateform.api.hap.Characteristic;
	const command = (run) => {
		run();
		setTimeout(() => {this.pushCoveringState(Serv, null);}, 200); // Homebridge shows the target as already reached : back to the real position, moving
	};
	const setPosition = (percent) => command(() => {
		Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'):'+percent+'%');
		Plateform.setAccessoryValue(percent, {UUID: Characteristic.TargetPosition.UUID}, Serv);
	});
	const handlers = {
		upOrOpen: () => {setPosition(100);},
		downOrClose: () => {setPosition(0);},
		stopMotion: () => {command(() => {this.stopCovering(eqLogic, Serv);});},
		goToLiftPercentage: (request) => {setPosition(Math.round(100 - request.liftPercent100thsValue / 100));},
	};
	const tilt = this.getCoveringTilt(Serv);
	if (tilt) {
		handlers.goToTiltPercentage = (request) => {command(() => {
			const angle = Math.round(request.tiltPercent100thsValue / 10000 * tilt.closed);
			Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'): inclinaison '+angle);
			Serv.matterTiltPending = {percent100ths: request.tiltPercent100thsValue, from: Number(Plateform.getAccessoryValue(tilt.current, Serv)), until: Date.now() + 3000};
			Plateform.setAccessoryValue(angle, tilt.target, Serv);
			setTimeout(() => {this.pushCoveringState(Serv, null);}, 3100); // Jeedom's own angle again if it didn't follow
		});};
	}
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.WindowCovering, {windowCovering: this.getCoveringAttributes(Serv)}, {windowCovering: handlers});
};

// -- getCoveringTilt
// -- Desc : the tilt of a flap : {target : HomeKit characteristic of its slider, generic_type : of its info, closed : angle of the closed slats}, or null when it has none.
// --        0 = open slats (HomeKit), closed = the furthest end of the slider (90 by default)
JeedomMatter.prototype.getCoveringTilt = function(Serv) {
	const Characteristic = this.Plateform.api.hap.Characteristic;
	let current, target;
	if (Serv.actions.HorTiltSlider && Serv.infos.HorTiltState) {
		current = Characteristic.CurrentHorizontalTiltAngle;
		target = Characteristic.TargetHorizontalTiltAngle;
	} else if (Serv.actions.VerTiltSlider && Serv.infos.VerTiltState) {
		current = Characteristic.CurrentVerticalTiltAngle;
		target = Characteristic.TargetVerticalTiltAngle;
	} else {
		return null;
	}
	const props = Serv.getCharacteristic(target).props;
	return {current: {UUID: current.UUID}, target: {UUID: target.UUID}, closed: (Math.abs(props.minValue) > Math.abs(props.maxValue) ? props.minValue : props.maxValue) || 90};
};

// -- getCoveringAttributes
// -- Desc : Matter windowCovering attributes of a flap, from the position and the movement known by the HomeKit service (service.Moving / service.TargetValue)
JeedomMatter.prototype.getCoveringAttributes = function(Serv) {
	const Plateform = this.Plateform;
	const Characteristic = Plateform.api.hap.Characteristic;
	const toPercent100ths = (percent) => Math.round((100 - Math.min(Math.max(percent, 0), 100)) * 100);
	const position = Number(Plateform.getAccessoryValue({UUID: Characteristic.CurrentPosition.UUID}, Serv)); // first : it also tells when the movement is over
	const current = Number.isFinite(position) ? toPercent100ths(position) : null; // null : unknown (equipment offline)
	const moving = (Serv.Moving !== undefined && Serv.Moving !== Characteristic.PositionState.STOPPED && Serv.TargetValue !== undefined && current !== null);
	const target = moving ? toPercent100ths(Serv.TargetValue) : current;
	const status = (target === current) ? 0 : (target < current ? 1 : 2); // 0 = stopped, 1 = opening, 2 = closing
	const attributes = {
		targetPositionLiftPercent100ths: target,
		currentPositionLiftPercent100ths: current,
		operationalStatus: {global: status, lift: status, tilt: 0},
	};
	const tilt = this.getCoveringTilt(Serv);
	if (tilt) {
		const angle = Number(Plateform.getAccessoryValue(tilt.current, Serv));
		const pending = Serv.matterTiltPending;
		let percent = Number.isFinite(angle) ? Math.round(Math.min(Math.abs(angle / tilt.closed), 1) * 10000) : null;
		if (pending && angle === pending.from && Date.now() < pending.until) { // just asked by a controller and not back from Jeedom yet
			percent = pending.percent100ths;
		} else {
			Serv.matterTiltPending = null;
		}
		attributes.targetPositionTiltPercent100ths = percent;
		attributes.currentPositionTiltPercent100ths = percent;
	}
	return attributes;
};

// -- stopCovering
// -- Desc : Matter "stop" : Action/Volet Bouton Stop (HomeKit has no stop for a flap); without it the command is refused, the flap goes on
JeedomMatter.prototype.stopCovering = function(eqLogic, Serv) {
	const Plateform = this.Plateform;
	const entry = (eqLogic.services.flap || []).find((cmd) => cmd.stop);
	if (!entry) {
		Plateform.log('warning','[Matter] '+Serv.matterDisplayName+' : arrêt demandé, mais pas de type générique "Action/Volet Bouton Stop"');
		return;
	}
	Plateform.log('info','[Commande de Matter]','Nom:'+Serv.matterDisplayName+'('+Serv.matterUUID+'): stop');
	Serv.Moving = Plateform.api.hap.Characteristic.PositionState.STOPPED;
	Serv.TargetValue = undefined;
	Plateform.jeedomClient.executeDeviceAction(entry.stop.id, 'flapStop', null).then((response) => {
		Plateform.log('info','[Commande envoyée à Jeedom]','cmdId:'+entry.stop.id,'action:flapStop','response:'+JSON.stringify(response));
	}).catch((err) => {
		Plateform.log('error','Erreur à l\'envoi de la commande flapStop vers '+entry.stop.id, err);
	});
};

// -- pushCoveringState
// -- Desc : Push the position, the target, the movement and the tilt of a flap to the Matter controller; no-op if Serv isn't a Matter accessory
JeedomMatter.prototype.pushCoveringState = function(Serv, logMessage) {
	if (!Serv.matterUUID) {return;}
	const attributes = this.getCoveringAttributes(Serv);
	if (logMessage) {
		const lift = attributes.currentPositionLiftPercent100ths;
		const tilt = attributes.currentPositionTiltPercent100ths;
		const sent = 'position:'+(lift === null ? 'inconnue' : Math.round(100 - lift / 100)+'%')+(tilt === undefined || tilt === null ? '' : ' inclinaison:'+Math.round(tilt / 100)+'%')+['',' (ouverture en cours)',' (fermeture en cours)'][attributes.operationalStatus.global];
		this.Plateform.log('info','[Commande envoyée à Matter]',logMessage.split(' Envoi valeur:')[0]+' Envoi '+sent+' dans '+Serv.matterDisplayName);
	}
	this.updateState(Serv.matterUUID, 'windowCovering', attributes).catch((err) => {
		this.Plateform.log('error','Erreur de MAJ Matter windowCovering :',err);
	});
};

// -- getBatteryCmd / getBatteryService
// -- Desc : In HomeKit the battery is a separate Service; in Matter it is the powerSource cluster of each accessory of the same eqLogic.
// --        getBatteryCmd returns the eqLogic's first BATTERY command (or null), getBatteryService a minimal pseudo-Serv so getAccessoryValue can read it
JeedomMatter.prototype.getBatteryCmd = function(eqLogic) {
	if (!eqLogic || !eqLogic.services || !Array.isArray(eqLogic.services.battery)) {return null;}
	for (const entry of eqLogic.services.battery) {
		if (entry && entry.battery) {return entry.battery;}
	}
	return null;
};
JeedomMatter.prototype.getBatteryService = function(eqLogic, batteryCmd) {
	return {eqID: eqLogic.id, eqLogic: eqLogic, cmd_id: batteryCmd.id, infos: {battery: batteryCmd, batteryCharging: this.getBatteryChargingCmd(eqLogic) || {id: 'NOT'}}};
};
// -- getBatteryChargingCmd
// -- Desc : BATTERY_CHARGING is an optional separate command (own entry in eqLogic.services.battery); null when the eqLogic has none
JeedomMatter.prototype.getBatteryChargingCmd = function(eqLogic) {
	if (!eqLogic || !eqLogic.services || !Array.isArray(eqLogic.services.battery)) {return null;}
	for (const entry of eqLogic.services.battery) {
		if (entry && entry.batteryCharging) {return entry.batteryCharging;}
	}
	return null;
};

// -- getBatteryPercentState / getBatteryChargeLevelState
// -- Desc : Matter powerSource.batPercentRemaining is uint8, double the percentage (0-200, 100% = 200), nullable
// --        Matter powerSource.batChargeLevel enum : 0 = Ok, 1 = Warning, 2 = Critical (HomeKit only knows normal/low, so low = Warning)
// --        batteryServ : pseudo-Serv from getBatteryService
JeedomMatter.prototype.getBatteryPercentState = function(batteryServ) {
	return toBatPercentRemaining(this.Plateform.getAccessoryValue({UUID: this.Plateform.api.hap.Characteristic.BatteryLevel.UUID}, batteryServ));
};
JeedomMatter.prototype.getBatteryChargeLevelState = function(batteryServ) {
	const Characteristic = this.Plateform.api.hap.Characteristic;
	const val = this.Plateform.getAccessoryValue({UUID: Characteristic.StatusLowBattery.UUID}, batteryServ);
	return (val === Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW) ? 1 : 0;
};
// -- getBatteryChargeState
// -- Desc : batChargeState from the optional BATTERY_CHARGING command; undefined when the eqLogic has none (Homebridge then leaves it at Unknown)
JeedomMatter.prototype.getBatteryChargeState = function(eqLogic, batteryServ) {
	if (!this.getBatteryChargingCmd(eqLogic)) {return undefined;}
	const Characteristic = this.Plateform.api.hap.Characteristic;
	return toBatChargeState(this.Plateform.getAccessoryValue({UUID: Characteristic.ChargingState.UUID}, batteryServ), Characteristic);
};

// -- attachPowerSource
// -- Desc : Add the powerSource cluster to a built Matter accessory when its eqLogic has a battery, and remember the accessory so pushBattery*State can update it.
// --        Every Matter accessory of an eqLogic carries its own copy (each one is a separate tile in the controller).
// --        Homebridge detects the Battery feature from the bat* attributes and advertises the PowerSource device type itself.
// -- Params --
// -- eqLogic : the jeedom eqLogic
// -- accessory : the Matter accessory descriptor built by buildOnOffAccessory/buildSensorAccessory
// -- Return : the same descriptor (untouched when the eqLogic has no battery, scenarios included)
JeedomMatter.prototype.attachPowerSource = function(eqLogic, accessory) {
	const batteryCmd = this.getBatteryCmd(eqLogic);
	if (!batteryCmd) {return accessory;}
	const batteryServ = this.getBatteryService(eqLogic, batteryCmd);
	accessory.clusters.powerSource = {
		status: 1, // PowerSourceStatus.Active
		order: 0,
		description: 'Battery',
		batPercentRemaining: this.getBatteryPercentState(batteryServ),
		batChargeLevel: this.getBatteryChargeLevelState(batteryServ),
		batReplacementNeeded: false,
		batReplaceability: 0, // Unspecified
	};
	const key = String(eqLogic.id);
	const state = {
		percent: accessory.clusters.powerSource.batPercentRemaining === null ? null : accessory.clusters.powerSource.batPercentRemaining / 2,
		charge: this.getBatteryChargeState(eqLogic, batteryServ),
		sent: undefined,
	};
	state.sent = deriveBatChargeState(state.charge, state.percent);
	this.powerSourceState.set(key, state);
	if (state.sent !== undefined) {accessory.clusters.powerSource.batChargeState = state.sent;}
	if (!this.powerSourceTargets.has(key)) {this.powerSourceTargets.set(key, new Map());}
	this.powerSourceTargets.get(key).set(accessory.UUID, accessory.displayName);
	return accessory;
};

// -- attachElectrical
// -- Desc : Power and energy (POWER / CONSUMPTION / PRODUCTION) of an equipment that isn't an outlet (which carries its own, see buildOnOffAccessory).
// --        They are clusters added to the Matter accessory of the equipment when only one can be controlled (light, flap, switch...). Otherwise (meter, sensors only, several lights...)
// --        they get an accessory of their own : an electrical sensor, one per power command. Apple Home shows no tile for it, only its values in its energy section.
// -- Params --
// -- eqLogic : the jeedom eqLogic
// -- monitors : its HomeKit PowerMonitor services
// -- accessories : the Matter accessories already built for the equipment (the electrical sensors are added to it)
JeedomMatter.prototype.attachElectrical = function(eqLogic, monitors, accessories) {
	if (!monitors.length || eqLogic.matterServ) {return;}
	const controllable = accessories.filter((accessory) => {
		const built = this.rebuilders.get(accessory.UUID);
		if (built && built.Serv && built.Serv.actions && built.Serv.actions.Push) {return false;} // a button without state isn't what consumes
		return Object.keys(accessory.handlers || {}).some((cluster) => cluster !== 'identify');
	});
	if (monitors.length === 1 && controllable.length === 1) {
		const host = controllable[0];
		const known = this.rebuilders.get(host.UUID);
		const Serv = this.electricalServiceOf(monitors[0], true);
		Serv.matterUUID = host.UUID;
		Serv.matterDisplayName = host.displayName;
		const attach = (accessory) => {
			if (accessory && accessory.clusters) {Object.assign(accessory.clusters, this.getElectricalClusters(Serv));}
			return accessory;
		};
		attach(host);
		if (known) {this.rebuilders.set(host.UUID, {rebuild: () => attach(known.rebuild()), Serv: known.Serv});}
		return;
	}
	monitors.forEach((monitor, i) => { // a consumption isn't tied to one of several powers : counted once, on the first
		const Serv = this.electricalServiceOf(monitor, i === 0);
		accessories.push(this.buildElectricalAccessory(eqLogic, Serv, monitors.length > 1 ? eqLogic.name+' '+Serv.infos.power.name : eqLogic.name));
	});
};

// -- electricalServiceOf
// -- Desc : What Matter needs to know of a HomeKit PowerMonitor service, kept in monitor.matterServ for its updates (pushPowerState / pushEnergyState)
JeedomMatter.prototype.electricalServiceOf = function(monitor, withEnergy) {
	const infos = {power: monitor.infos.power};
	if (withEnergy) {
		infos.consumption = monitor.infos.consumption;
		infos.production = monitor.infos.production;
	}
	monitor.matterServ = {eqID: monitor.eqID, eqLogic: monitor.eqLogic, cmd_id: monitor.cmd_id, subtype: monitor.subtype, infos: infos, actions: {}};
	return monitor.matterServ;
};
JeedomMatter.prototype.getElectricalClusters = function(Serv) {
	const clusters = {};
	const power = this.getPowerState(Serv);
	if (power !== null) {clusters.electricalPowerMeasurement = {activePower: power};}
	const energy = this.getEnergyAttributes(Serv);
	if (energy !== null) {clusters.electricalEnergyMeasurement = energy;}
	return clusters;
};
JeedomMatter.prototype.buildElectricalAccessory = function(eqLogic, Serv, displayName) {
	const Plateform = this.Plateform;
	const clusters = this.getElectricalClusters(Serv);
	if (!clusters.electricalPowerMeasurement) {clusters.electricalPowerMeasurement = {activePower: null};} // no value yet
	return buildSensorAccessory(Plateform, eqLogic, Serv, displayName, Plateform.api.matter.deviceTypes.ElectricalSensor, clusters);
};

// -- pushPowerSourceState
// -- Desc : Push powerSource attributes to every Matter accessory of the battery's eqLogic; no-op if that eqLogic has none
// -- Params --
// -- Serv : the HomeKit Battery service (its eqID identifies the eqLogic)
// -- attributes : partial powerSource state, e.g. {batPercentRemaining: 180}
JeedomMatter.prototype.pushPowerSourceState = function(Serv, attributes, logMessage) {
	const targets = this.powerSourceTargets.get(String(Serv.eqID));
	if (!targets) {return;}
	for (const [uuid, displayName] of targets) {
		this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+displayName);
		this.updateState(uuid, 'powerSource', attributes).catch((err) => {
			this.Plateform.log('error','Erreur de MAJ Matter powerSource :',err);
		});
	}
};
JeedomMatter.prototype.pushBatteryPercentState = function(Serv, value, logMessage) {
	const batPercentRemaining = toBatPercentRemaining(value);
	if (batPercentRemaining === null) {return;}
	const attributes = {batPercentRemaining: batPercentRemaining};
	// crossing the "full" threshold changes the deduced charge state too
	const state = this.powerSourceState.get(String(Serv.eqID));
	if (state) {
		state.percent = batPercentRemaining / 2;
		const batChargeState = deriveBatChargeState(state.charge, state.percent);
		if (batChargeState !== undefined && batChargeState !== state.sent) {
			attributes.batChargeState = batChargeState;
			state.sent = batChargeState;
		}
	}
	this.pushPowerSourceState(Serv, attributes, logMessage);
};
JeedomMatter.prototype.pushBatteryChargeLevelState = function(Serv, value, logMessage) {
	const low = (value === this.Plateform.api.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW);
	this.pushPowerSourceState(Serv, {batChargeLevel: low ? 1 : 0}, logMessage);
};
JeedomMatter.prototype.pushBatteryChargeState = function(Serv, value, logMessage) {
	const charge = toBatChargeState(value, this.Plateform.api.hap.Characteristic);
	if (charge === undefined) {return;}
	const state = this.powerSourceState.get(String(Serv.eqID));
	if (state) {state.charge = charge;}
	const batChargeState = deriveBatChargeState(charge, state ? state.percent : null);
	if (state) {state.sent = batChargeState;}
	this.pushPowerSourceState(Serv, {batChargeState: batChargeState}, logMessage);
};

// -- BUTTON_LONG_PRESS_MS : how long a Matter button must be held to be a long press; short (Matter's default is 2 s), Jeedom already knows that it's a long one
const BUTTON_LONG_PRESS_MS = 500;

// -- buildButtonsAccessory
// -- Desc : Build the Matter accessory of the buttons of an equipment (remote, wall switch, doorbell) : one accessory holding one momentary switch per button (its "parts"),
// --        or the switch itself when there is only one button. Buttons have no state : only events are sent (pushButtonEvent)
// -- Params --
// -- eqLogic : the jeedom eqLogic
// -- remote : {subtype, buttons : [{Serv : its HomeKit service, name, double, long : offered besides the single press}]}, subtype being used for the UUID like the one of a service
// -- displayName : name to give to the Matter accessory
JeedomMatter.prototype.buildButtonsAccessory = function(eqLogic, remote, displayName) {
	const Plateform = this.Plateform;
	const matter = Plateform.api.matter;
	const deviceTypeOf = (button) => { // only the presses that the button can send are declared, controllers offer them in their automations
		const features = ['MomentarySwitch', 'MomentarySwitchRelease'];
		if (button.long) {features.push('MomentarySwitchLongPress');}
		if (button.double) {features.push('MomentarySwitchMultiPress');}
		return matter.deviceTypes.GenericSwitch.with(matter.deviceRequirements.GenericSwitch.SwitchServer.with(...features));
	};
	const clustersOf = (button) => {
		const cluster = {numberOfPositions: 2, currentPosition: 0};
		if (button.long) {cluster.longPressDelay = BUTTON_LONG_PRESS_MS;}
		if (button.double) {cluster.multiPressMax = 2;}
		return {switch: cluster};
	};
	let accessory;
	if (remote.buttons.length === 1) {
		accessory = buildSensorAccessory(Plateform, eqLogic, remote, displayName, deviceTypeOf(remote.buttons[0]), clustersOf(remote.buttons[0]));
		remote.buttons[0].Serv.matterButton = {uuid: remote.matterUUID, displayName: displayName};
	} else {
		accessory = buildSensorAccessory(Plateform, eqLogic, remote, displayName, matter.deviceTypes.BridgedNode, {});
		// a container has nothing to identify itself with : no identify cluster
		delete accessory.clusters.identify;
		delete accessory.handlers;
		accessory.parts = remote.buttons.map((button) => {
			const id = 'button-'+button.Serv.subtype;
			button.Serv.matterButton = {uuid: remote.matterUUID, partId: id, displayName: displayName+' / '+button.name};
			return {id: id, displayName: truncate32(button.name), deviceType: deviceTypeOf(button), clusters: clustersOf(button)};
		});
	}
	return accessory;
};

// -- pushButtonEvent
// -- Desc : Send a press received from Jeedom to the Matter controller; no-op if Serv isn't a Matter button. The presses of a button are sent one after the other.
// -- value : HomeKit's ProgrammableSwitchEvent (0 = single, 1 = double, 2 = long)
// -- info : the Jeedom info that changed : with one info per kind of press, it tells which one it is
JeedomMatter.prototype.pushButtonEvent = function(Serv, value, info, logMessage) {
	const button = Serv.matterButton;
	if (!button) {return;}
	const kinds = {'SWITCH_STATELESS_SINGLE': 0, 'SWITCH_STATELESS_DOUBLE': 1, 'SWITCH_STATELESS_LONG': 2};
	if (info && kinds[info.generic_type] !== undefined) {value = kinds[info.generic_type];}
	const gesture = ['singlePress', 'doublePress', 'longPress'][value];
	if (!gesture) {return;}
	this.Plateform.log('info','[Commande envoyée à Matter]',logMessage+' dans '+button.displayName);
	const options = {longPressDelayMs: BUTTON_LONG_PRESS_MS + 200};
	if (button.partId) {options.partId = button.partId;}
	button.queue = Promise.resolve(button.queue).then(() => this.Plateform.api.matter.switch.emitGesture(button.uuid, gesture, options)).catch((err) => {
		this.Plateform.log('error','Erreur de l\'envoi à Matter de l\'appui sur '+button.displayName+' :',err);
	});
};

// -- getMatterUUIDs
// -- Desc : UUIDs of the Matter accessories that a HomeKit accessory may have given birth to.
// --        A Matter accessory's UUID is generated from the subtype of its HomeKit service ('matter-' + subtype), and HAP keeps the subtype in its cache,
// --        so it can be recomputed for an accessory restored after a restart. A service that never had a Matter accessory (thermostat, lock...) just gives an unknown UUID.
// -- Params --
// -- hapAccessory : the HomeKit PlatformAccessory (cached or not)
// -- Return : array of UUIDs, without duplicates
JeedomMatter.prototype.getMatterUUIDs = function(hapAccessory) {
	const uuids = new Set();
	if (!hapAccessory || !Array.isArray(hapAccessory.services)) {return [];}
	for (const svc of hapAccessory.services) {
		if (svc && svc.subtype) {uuids.add(this.Plateform.api.hap.uuid.generate('matter-' + svc.subtype));}
	}
	return [...uuids];
};

// -- unregisterForAccessory
// -- Desc : Unregister from Matter what belongs to a HomeKit accessory that is being removed (disabled in Jeedom, or swept by the RAMASSE-MIETTES).
// --        Homebridge ignores an unknown UUID (debug log only) and clears its Matter cache for it, so no need to know which services really were in Matter.
// --        UUIDs built during this run are kept : a renamed accessory or a room change makes the old HomeKit accessory disappear and a new one appear with the same services,
// --        hence the same Matter UUIDs, which must not be removed.
// -- Params --
// -- hapAccessory : the HomeKit accessory being removed (its services are read before it is dropped)
JeedomMatter.prototype.unregisterForAccessory = function(hapAccessory) {
	try {
		const toRemove = this.getMatterUUIDs(hapAccessory).filter((uuid) => !this.activeUUIDs.has(uuid));
		if (!toRemove.length) {return;}
		this.unregisterUUIDs(toRemove, hapAccessory.displayName || '?', (uuid) => truncate32(hapAccessory.displayName || uuid));
	}
	catch(e) {
		this.Plateform.log('error','Erreur de la fonction unregisterForAccessory :',e);
	}
};

// -- keepCached
// -- Desc : Keep the cached Matter accessories of an equipment left aside (see setAside) : not swept by sweepStaleCached
JeedomMatter.prototype.keepCached = function(hapAccessory) {
	for (const uuid of this.getMatterUUIDs(hapAccessory)) {this.activeUUIDs.add(uuid);}
};

// -- unregisterUUIDs
// -- Desc : Unregister Matter accessories from Homebridge by UUID, containing errors (sync or async)
// -- Params --
// -- uuids : non empty array of Matter UUIDs
// -- origin : name used in the log
// -- nameOf : function(uuid) giving the displayName of the descriptor
JeedomMatter.prototype.unregisterUUIDs = function(uuids, origin, nameOf) {
	const Plateform = this.Plateform;
	// only UUID is used by Homebridge, but deviceType must be set (it is read to tell bridged from external accessories)
	const descriptors = uuids.map((uuid) => ({UUID: uuid, displayName: nameOf(uuid), deviceType: Plateform.api.matter.deviceTypes.OnOffOutlet}));
	Plateform.log('info','[Suppression dans Matter]',descriptors.length+' accessoire(s) Matter pour '+origin);
	for (const uuid of uuids) {
		this.forgetPowerSource(uuid);
		this.cachedUUIDs.delete(uuid);
		this.rebuilders.delete(uuid);
		this.missingClusters.delete(uuid);
	}
	Plateform.api.matter.unregisterPlatformAccessories('homebridge-jeedom', 'Jeedom', descriptors).catch((err) => {
		Plateform.log('error','Erreur de la suppression d\'accessoire(s) Matter :',err);
	});
};

// -- rememberCached
// -- Desc : Called by Homebridge (configureMatterAccessory) for each Matter accessory restored from its cache, before the platform launches.
// --        Gives the list of what really exists in Matter, whatever the HomeKit cache still knows.
// -- Params --
// -- accessory : the cached Matter accessory (UUID, displayName...)
JeedomMatter.prototype.rememberCached = function(accessory) {
	if (accessory && accessory.UUID) {this.cachedUUIDs.set(accessory.UUID, accessory.displayName || accessory.UUID);}
};

// -- sweepStaleCached
// -- Desc : Unregister the cached Matter accessories that were not built during this run (service removed from an equipment, equipment removed, old accessory with no HomeKit counterpart anymore).
// --        To call once everything is built and no error occurred (RAMASSE-MIETTES).
// --        Safety : if nothing at all was built while Matter has cached accessories, Jeedom most likely answered empty/failed, so nothing is removed.
JeedomMatter.prototype.sweepStaleCached = function() {
	try {
		const stale = [...this.cachedUUIDs.keys()].filter((uuid) => !this.activeUUIDs.has(uuid));
		if (!stale.length) {return;}
		if (this.activeUUIDs.size === 0) {
			this.Plateform.log('warning','[Matter] Aucun accessoire Matter construit alors que '+stale.length+' sont en cache : aucune suppression Matter par sécurité');
			return;
		}
		this.unregisterUUIDs(stale, 'le cache Matter (plus dans Jeedom)', (uuid) => truncate32(this.cachedUUIDs.get(uuid)));
	}
	catch(e) {
		this.Plateform.log('error','Erreur de la fonction sweepStaleCached :',e);
	}
};

// -- forgetPowerSource
// -- Desc : Drop a removed Matter accessory from the battery push targets (and the eqLogic's battery state once it has none left)
JeedomMatter.prototype.forgetPowerSource = function(uuid) {
	for (const [eqId, targets] of this.powerSourceTargets) {
		if (targets.delete(uuid) && targets.size === 0) {
			this.powerSourceTargets.delete(eqId);
			this.powerSourceState.delete(eqId);
		}
	}
};

// -- registerAccessories
// -- Desc : Register the Matter accessories built for a Jeedom equipment (or the scenarios) with Homebridge, isolating Matter errors from the HAP error path.
// --        Once Homebridge has finished (Homebridge >= 2.5.0), they are brought up to date (refreshAccessory) : the ones restored from its cache keep their cached values,
// --        and a new one may have missed a Jeedom update received between its build and its registration.
// -- Params --
// -- matterAccessories : array of Matter accessory descriptors built by the build*Accessory functions
JeedomMatter.prototype.registerAccessories = function(matterAccessories) {
	try{
		this.Plateform.api.matter.registerPlatformAccessories('homebridge-jeedom', 'Jeedom', matterAccessories).then(() => {
			for (const accessory of matterAccessories) {
				this.refreshAccessory(accessory.UUID).catch((err) => {
					this.Plateform.log('error','Erreur de la remise à jour Matter de '+accessory.displayName+' :',err);
				});
			}
		}).catch((err) => {
			this.Plateform.log('error','Erreur de l\'enregistrement d\'accessoire(s) Matter :',err);
		});
	}
	catch(e){
		this.Plateform.log('error','Erreur de la fonction registerAccessories :',e);
		console.error(e.stack);
	}
};

// -- sameMatterValue
// -- Desc : Whether a Matter state already holds a value : objects are compared on the keys we give (the state may hold more, e.g. energy timestamps)
function sameMatterValue(current, wanted) {
	if (wanted !== null && typeof wanted === 'object' && !Array.isArray(wanted)) {
		if (current === null || typeof current !== 'object') {return false;}
		return Object.keys(wanted).every((key) => sameMatterValue(current[key], wanted[key]));
	}
	if (Array.isArray(wanted)) {return JSON.stringify(current) === JSON.stringify(wanted);}
	return current === wanted;
}

// -- productLabelOf
// -- Desc : The product label Homebridge gives a bridged accessory : its name without the manufacturer (Matter forbids the vendor name in it), else the model, else "Device"
function productLabelOf(displayName, manufacturer, model) {
	let label = displayName || '';
	const idx = manufacturer ? label.toLowerCase().indexOf(manufacturer.toLowerCase()) : -1;
	if (idx !== -1) {
		label = (label.slice(0, idx) + label.slice(idx + manufacturer.length)).replace(/\s+/g, ' ').replace(/^[\s\-_:,]+|[\s\-_:,]+$/g, '');
	}
	return truncateBytes(label || model || 'Device', 64);
}

// -- refreshAccessory
// -- Desc : Bring a Matter accessory up to date once registered. Homebridge keeps an accessory restored from its cache as it was cached, only attaching our handlers :
// --        the values given at registration are only used by a new accessory (homebridge-matter wiki), so a restored one would show the values of the previous start
// --        (state, ranges, name) until each of them changes in Jeedom; and a new one may have missed a Jeedom update received before it was registered.
// --        Its descriptor is built again from Jeedom's current values (now, so an update received meanwhile isn't overwritten), without the defaults used when Jeedom has no value,
// --        and each cluster holding a different value is sent again whole (energy imported and exported go together, a color temperature with its range).
// -- Params --
// -- uuid : UUID of the registered Matter accessory
JeedomMatter.prototype.refreshAccessory = async function(uuid) {
	const rebuilder = this.rebuilders.get(uuid);
	const api = this.Plateform.api.matter;
	if (!rebuilder || typeof api.getAccessoryState !== 'function') {return;}
	let fresh;
	const fakegato = this.Plateform.fakegato;
	this.rebuilding = true;
	this.Plateform.fakegato = false; // the values are read again : no second Eve history entry (synchronous, so nothing else runs meanwhile)
	try {fresh = rebuilder.rebuild();}
	finally {
		this.rebuilding = false;
		this.Plateform.fakegato = fakegato;
	}
	if (!fresh || !fresh.clusters) {return;}
	const wanted = Object.assign({}, fresh.clusters, {bridgedDeviceBasicInformation: {
		nodeLabel: truncate32(fresh.displayName),
		vendorName: truncate32(fresh.manufacturer),
		productName: truncate32(fresh.model),
		productLabel: productLabelOf(fresh.displayName, fresh.manufacturer, fresh.model),
	}});
	delete wanted.identify; // nothing to keep in step
	const Serv = rebuilder.Serv;
	if (wanted.colorControl && Serv) {
		const colorControl = Object.assign({}, wanted.colorControl);
		// defaults (no value in Jeedom, emulated color temperature) : the cached values are better
		if (Serv.matterCtUnknown) {delete colorControl.colorTemperatureMireds;}
		// in color temperature mode, the color isn't sent : Apple Home shows the color attribute written last, whatever the mode (see pushLightColorState)
		if (Serv.matterColorUnknown || colorControl.colorMode === MATTER_COLOR_MODE_CT) {
			delete colorControl.currentHue; delete colorControl.currentSaturation; delete colorControl.currentX; delete colorControl.currentY;
		}
		wanted.colorControl = colorControl;
	}
	if (wanted.levelControl && Serv && Serv.matterLevelUnknown) {
		// a light off since the start : keep the level it had (its last brightness, used to turn it on again) rather than the 100 % guess
		const level = await api.getAccessoryState(uuid, 'levelControl');
		const percent = level ? matterLevelToPercent(level.currentLevel) : null;
		if (percent !== null) {
			Serv.matterLastBright = percent;
			Serv.matterLevelUnknown = false;
			wanted.levelControl = Object.assign({}, wanted.levelControl);
			delete wanted.levelControl.currentLevel;
		}
	}
	const changed = [];
	const missing = [];
	for (const [cluster, all] of Object.entries(wanted)) {
		const attributes = Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined));
		if (!Object.keys(attributes).length) {continue;}
		const current = await api.getAccessoryState(uuid, cluster);
		if (current === undefined) { // not registered (Homebridge logged why), or a cluster the restored accessory doesn't have (e.g. a power sensor added since)
			missing.push(cluster);
			continue;
		}
		if (Object.keys(attributes).every((key) => sameMatterValue(current[key], attributes[key]))) {continue;}
		await api.updateAccessoryState(uuid, cluster, attributes); // a failure is logged by Homebridge (it isn't returned)
		changed.push(cluster);
	}
	if (changed.length) {this.Plateform.log('info','[Matter] '+fresh.displayName+' : état remis à jour ('+changed.join(', ')+')');}
	if (missing.length && missing.length < Object.keys(wanted).length) { // registered, but without these clusters : Homebridge refuses (and logs) every update of them
		const known = this.missingClusters.get(uuid) || new Set();
		const added = missing.filter((cluster) => !known.has(cluster));
		missing.forEach((cluster) => known.add(cluster));
		this.missingClusters.set(uuid, known);
		if (added.length) {
			this.Plateform.log('warning','[Matter] '+fresh.displayName+' : l\'accessoire Matter n\'a pas '+added.map(missingClusterLabel).join(', ')+' : pas de mise à jour en Matter (commande ajoutée après la création de l\'accessoire ?). '+
				'Pour l\'avoir : décochez l\'équipement pour Homebridge, redémarrez le démon, recochez-le et redémarrez (il faudra le replacer dans sa pièce dans Maison).');
		}
	}
};

module.exports.createHelper = function(Plateform) {
	return new JeedomMatter(Plateform);
};
