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
/* jshint esversion: 11,node: true,-W041: false */
'use strict';

let EVE_CHARACTERISTICS = []; // characteristics recorded in the history shown by the Eve app : {service (any if absent), characteristic, value}
// values each type of Eve history can show, with their name in fakegato-history. Other combinations use its type custom, which keeps the names below
const EVE_TYPES = {
	switch: {status:'status'},
	motion: {motion:'status'},
	door: {contact:'status'},
	energy: {power:'power'},
	weather: {temp:'temp', humidity:'humidity', pressure:'pressure'},
	room: {temp:'temp', humidity:'humidity', ppm:'ppm'},
	room2: {temp:'temp', humidity:'humidity', voc:'voc'},
	thermo: {temp:'currentTemp', setTemp:'setTemp', valvePosition:'valvePosition'},
};
let Access, Accessory, Service, Characteristic, AdaptiveLightingController, UUIDGen, Units, Formats, Perms, FakeGatoHistoryService, HapStatusError, HAPStatus;
const fs = require('fs');
const os = require('os');
const myLogger = require('./lib/myLogger').myLogger;
const express = require('express');
const crypto = require('crypto');

const debug = {};
debug.DEBUG = 100;
debug.INFO = 200;
debug.WARNING = 300;
debug.ERROR = 400;
debug.NO = 1000;
let hasError = false;
let DEV_DEBUG=false;
const GenericAssociated = ['GENERIC_INFO','SHOCK','RAIN_CURRENT','RAIN_TOTAL','WIND_SPEED','WIND_DIRECTION','MODE_STATE'];
const CO_ALARM_THRESHOLD_PPM = 50; // sans commande CO Alarme, l'alarme CO est déduite du niveau en ppm (premier seuil d'alarme de la norme EN 50291)
const HISTORY_MAX_LINES = 1000;
const HISTORY_KEPT_LINES = 800;
const PushButtonAssociated = ['PUSH_BUTTON','CAMERA_UP','CAMERA_DOWN','CAMERA_LEFT','CAMERA_RIGHT','CAMERA_ZOOM','CAMERA_DEZOOM','CAMERA_PRESET','FLAP_UP','FLAP_DOWN','FLAP_STOP'];

module.exports = function(homebridge) {
	Accessory = homebridge.platformAccessory;
	Service = homebridge.hap.Service;
	Characteristic = homebridge.hap.Characteristic;
	Access = homebridge.hap.Access;
	Units = homebridge.hap.Units;
	Formats = homebridge.hap.Formats;
	Perms = homebridge.hap.Perms;
	AdaptiveLightingController = homebridge.hap.AdaptiveLightingController;
	UUIDGen = homebridge.hap.uuid;
	HapStatusError = homebridge.hap.HapStatusError;
	HAPStatus = homebridge.hap.HAPStatus;
	FakeGatoHistoryService = require('fakegato-history')(homebridge);
	RegisterCustomCharacteristics();
	EVE_CHARACTERISTICS = [
		{characteristic:Characteristic.On, value:'status'},
		{characteristic:Characteristic.PPM, value:'ppm'},
		{characteristic:Characteristic.VOCDensity, value:'voc'},
		{characteristic:Characteristic.ContactSensorState, value:'contact'},
		{characteristic:Characteristic.CurrentAmbientLightLevel, value:'lux'},
		{service:Service.TemperatureSensor, characteristic:Characteristic.CurrentTemperature, value:'temp'},
		{service:Service.Thermostat, characteristic:Characteristic.CurrentTemperature, value:'temp'},
		{characteristic:Characteristic.TargetTemperature, value:'setTemp'},
		{characteristic:Characteristic.ValvePosition, value:'valvePosition'},
		{service:Service.HumiditySensor, characteristic:Characteristic.CurrentRelativeHumidity, value:'humidity'},
		{characteristic:Characteristic.AirPressure, value:'pressure'},
		{characteristic:Characteristic.MotionDetected, value:'motion'},
		{characteristic:Characteristic.CurrentPowerConsumption, value:'power'},
	];
	homebridge.registerPlatform('homebridge-jeedom', 'Jeedom', JeedomPlatform, true);
};

// -- JeedomPlatform
// -- Desc : Main Class, used by Homebridge to construct the platform object
// -- Params --
// -- logger : homebridge logger object, contain a prefix
// -- config : homebridge's config.json file object
// -- api : homebridge api
// -- Return : nothing
function JeedomPlatform(logger, config, api) {
	try{
		this.config = config || {};
		this.accessories = [];
		if(config.debugLevel == 0) {
			config.debugLevel = 100;
			DEV_DEBUG = true;
		}
		this.debugLevel = config.debugLevel || debug.ERROR;
		let logPath = api.user.storagePath()+'/../../../../log/';
		if (!fs.existsSync(logPath)) {
			logPath = '/tmp/';
		}
		this.historyFile = logPath+'homebridge_historique';
		this.history = []; // accessories added to / removed from HomeKit during this start, see writeHistory
		this.log = myLogger.createMyLogger(this.debugLevel,logger,logPath);
		this.log('debugLevel:'+this.debugLevel);
		this.myPlugin = config.myPlugin;
		this.adaptiveEnabled = config.adaptiveEnabled;
		
		this.pathHomebridgeConf = api.user.storagePath()+'/';
		this.startId = Date.now(); // tells this start from the previous ones, in what is saved
		
		this.fakegato=false;
		if(config.fakegato==true) {
			this.fakegato=true;
		}
		
		if (!config.url || 
			config.url == "http://:80" ||
			config.url == 'https://:80') {
			this.log('error',"Adresse Jeedom non configurée, Veuillez la configurer avant de relancer.");
			process.exit(1);
		} else if(config.url.indexOf('https') !== -1) {
			this.log('error',"Adresse Jeedom utilise https en interne, non supporté mais on essaie :"+config.url);	
			// process.exit(1);
		} else {
			this.log('info',"Adresse Jeedom bien configurée :"+config.url);	
		}
		
		this.app = express();
		this.app.set("query parser", "extended");
		// every route needs the plugin's API key (written in config.json by the Jeedom plugin), sent by Jeedom as Bearer.
		// The server only listens on 127.0.0.1, the key also protects it from the other programs of the machine. Compared in constant time
		const daemonApiKey = Buffer.from(config.daemonApiKey || '');
		let lastRefusedLog = 0;
		this.app.use((req, res, next) => {
			const received = Buffer.from((/^Bearer\s+(\S+)$/i.exec(req.get('Authorization') || '') || [])[1] || '');
			if (daemonApiKey.length && received.length === daemonApiKey.length && crypto.timingSafeEqual(received, daemonApiKey)) {return next();}
			if (Date.now() - lastRefusedLog > 60 * 1000) { // one line a minute at most
				lastRefusedLog = Date.now();
				this.log('warning',"Requête refusée (clé API absente ou invalide) : "+req.method+" "+req.path+" depuis "+req.ip);
			}
			res.status(401).json({'result':'ko','msg':'Unauthorized'});
		});
		this.app.get('/config', this.ConfigCMD.bind(this));
		// état pour le bandeau de la page de configuration du plugin (temps de réponse, nombre d'accessoires)
		this.app.get('/ping', (req, res) => {
			res.json({'result':'ok','uptime':Math.round(process.uptime()),'accessories':Array.isArray(this.accessories) ? this.accessories.length : 0});
		});
		this.app.use((err, req, res, _next) => {
			res.type('json');
			const msg = err && err.message ? err.message : String(err);
			this.log('error','Erreur du serveur de configuration : '+msg);
			res.json({'result':'ko','msg':msg});
		});	
		
		this.DEV_DEBUG = DEV_DEBUG; // for passing by
		this.USE_QUEUES = config.USE_QUEUES || 1; // 0 = NO, or 1 or 2 etc for the concurrent tasks
		this.jeedomClient = require('./lib/jeedom-api').createClient(config.url, config.apikey, this, config.myPlugin);
		this.rooms = {};
		this.updateSubscriptions = [];
		this.countAside = 0; // equipments left aside, see setAside
		
		this.lastPoll = 0;
		this.pollingUpdateRunning = false;
		this.pollingID = null;
		this.settingLight = false;
		this.settingFan = false;
		
		this.pollerPeriod = config.pollerperiod;
		if ( typeof this.pollerPeriod === 'string') {
			this.pollerPeriod = parseInt(this.pollerPeriod);
		} else if (!this.pollerPeriod) {
			this.pollerPeriod = 0.05; // 0.05 is Nice between 2 calls
		}
		if (api) {
			this.api = api;
			this.useMatter = Boolean(api.isMatterAvailable && api.isMatterAvailable() &&
				api.isMatterEnabled && api.isMatterEnabled()) &&
				config.matterEnabled === true;
			if (this.useMatter) {this.matter = require('./lib/matter.js').createHelper(this);}
			this.api.on('didFinishLaunching',() => {
				/** Listen **/
				let port=0;
				if(fs.existsSync('/homebridge/')) { port=8582; } // if docker, use the port next to homebridge-config-ui
				// only Jeedom, on the same machine (or the same Docker container), talks to this server
				this.server = this.app.listen(port, '127.0.0.1', () => {
					this.log('info',"On écoute les messages de Jeedom sur 127.0.0.1:"+this.server.address().port);
					this.jeedomClient.daemonIsReady(this.server.address().port).catch((err) => {this.log('warning',"Port du démon non transmis à Jeedom (le changement de niveau de log ne s'appliquera qu'au redémarrage) : "+(err && err.message ? err.message : err));});
				});
				this.addAccessories();
			});
		}
	}
	catch (e) {
		this.log('error','Erreur de la Fonction JeedomPlatform : ',e);	
		console.error(e.stack);
	}
}

JeedomPlatform.prototype.ConfigCMD = function(req, res) {
	res.type('json');
	res.status(202);
	
	this.log('info','Recu une configuration de jeedom :'+JSON.stringify(req.query));
	
	if ('setting' in req.query === false) {
		const error="Pour faire une config, le démon a besoin de son nom";
		this.log('error',error); 
		res.json({'result':'ko','msg':error});
		return;
	}
	if ('value' in req.query === false) {
		const error="Pour faire une config, le démon a besoin d'une valeur a configurer";
		this.log('error',error); 
		res.json({'result':'ko','msg':error});
		return;
	}
	
	switch(req.query.setting) {
		case 'sendLoglevel':
			this.debugLevel = req.query.value;
			this.log.changeLevel(this.debugLevel);
		break;
		case 'changeUSE_QUEUES':
			this.USE_QUEUES=parseInt(req.query.value);
			this.jeedomClient.changeQueueSys(this.USE_QUEUES);
		break;
		default: {
			const error = "Configuration inexistante";
			this.log('error','ERROR CONFIG: ' + req.query.setting + ' : '+error);
			res.json({'result':'ko','msg':error});
			return;
		}
	}
	this.log('conf',"Configuration de : "+req.query.setting+" effectuée avec la valeur : "+((typeof req.query.value == "object")?JSON.stringify(req.query.value):req.query.value));
	res.json({'result':'ok','value':req.query.value});
};


// -- addAccessories
// -- Desc : Accessories creation, we get a full model from jeedom and put it in local cache
// -- Return : nothing
JeedomPlatform.prototype.addAccessories = function() {
	try{
		this.log('Synchronisation Jeedom <> Homebridge...');
		this.jeedomClient.getModel()
			.then((model) => { // we got the base Model from the API
				if(model && typeof model === 'object' && model.config && typeof model.config === 'object' && model.config.datetime) {
					this.lastPoll=model.config.datetime;
					
					this.log('debug','Enumération des objets Jeedom (Pièces)...');
					if(model.objects && typeof model.objects === 'object' && Object.keys(model.objects).length !== 0) {
						model.objects.map((r) => {
							this.rooms[r.id] = r.name;
							this.log('debug','Pièce > ' + r.name);
						});
					} else {
						this.log('error','Pièce > '+model.objects);
						throw new Error("Liste des pièces vide ou invalide, vérifiez que vous avez bien coché au moins une pièce à envoyer à homebridge !");
					}

					this.emptyCache = Object.keys(this.accessories).length === 0;
					this.sources = {devices: Array.isArray(model.eqLogics) ? model.eqLogics : [], scenarios: Array.isArray(model.scenarios) ? model.scenarios : []}; // see goneReason

					// what changed in Jeedom since the previous start (generic types, settings, plugin configuration, versions), found by the plugin
					if (Array.isArray(model.config.changes)) {this.appendHistory(model.config.changes.filter((line) => typeof line === 'string'));}

					this.log('Enumération des scénarios Jeedom...');
					this.JeedomScenarios2HomeKitAccessories(model.scenarios);
					
					this.log('Enumération des périphériques Jeedom...');
					if(model.eqLogics && typeof model.eqLogics === 'object' && Object.keys(model.eqLogics).length !== 0) {
						this.JeedomDevices2HomeKitAccessories(model.eqLogics);
					} else {
						this.log('error','Périf > '+model.eqLogics);
						throw new Error('eqLogics list empty');	
					}
				} else {
					this.log('error','Model invalide > ',model);
					throw new Error('Invalid Model');
				}
			}).catch((err) => {
				this.log('error','#2 Erreur de récupération des données Jeedom: ' , err);
				if(err && err.stack) { console.error(err.stack); }
			});
	}
	catch(e){
		this.log('error','Erreur de la fonction addAccessories :',e);
		console.error(e.stack);
	}
};

JeedomPlatform.prototype.JeedomScenarios2HomeKitAccessories = function(scenarios) {
	try{

		if (scenarios) {
			var matterAccessories = [];
			scenarios.sort((a, b) => {
				// reorder by room name asc and name asc
				const aC = this.rooms[a.object_id] + a.name;
				const bC = this.rooms[b.object_id] + b.name;
				return aC.localeCompare(bC);
			});

			const createScenario = (scenario) => {
				if (scenario.isActive == '1' &&
					scenario.object_id != null && 
					scenario.sendToHomebridge == '1') {

					this.log('debug','Scenario > '+JSON.stringify(scenario).replace("\n",''));
					this.log('┌──── ' + this.rooms[scenario.object_id] + ' > ' +scenario.name+' ('+scenario.id+')');
					

					const HBservice = {
						controlService : new Service.Switch(scenario.name),
						characteristics : [Characteristic.On],
					};
					const Serv = HBservice.controlService;
					Serv.eqLogic=scenario;
					Serv.actions={};
					Serv.infos={};
					Serv.infos.scenario=scenario;

							
					Serv.cmd_id = scenario.id;
					Serv.eqID = scenario.id;
					Serv.subtype = Serv.subtype || '';
					Serv.subtype = scenario.id + '-' + Serv.subtype;

					if(this.fakegato && !scenario.hasLogging) {
						// HBservice.characteristics.push(Characteristic.Sensitivity,Characteristic.Duration,Characteristic.LastActivation);

						// eqLogic.loggingService = {type:"motion", options:{storage:'googleDrive',folder:'fakegato',keyPath:'/home/pi/.homebridge/'},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};
						HBservice.characteristics.push(Characteristic.LastActivation);
						Serv.addCharacteristic(Characteristic.LastActivation);
						scenario.loggingService = {type:"switch", options:{storage:'fs',path:this.pathHomebridgeConf},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};

						scenario.hasLogging=true;
					}

					scenario.eqType_name = "Scenario";
					scenario.logicalId = "";
					scenario.origName = scenario.name;
					if(this.useMatter) {matterAccessories.push(this.matter.buildOnOffAccessory(scenario, Serv, scenario.name));}

					const createdAccessory = this.createAccessory([HBservice], scenario);
					this.addAccessory(createdAccessory);
					this.log('└─────────');
					
				}
				else
				{
					this.log('debug','Scenario > '+JSON.stringify(scenario).replace("\n",''));
					this.log('┌──── ' + this.rooms[scenario.object_id] + ' > ' +scenario.name+' ('+scenario.id+')');
					var Messg= '│ Scenario ';
					Messg += scenario.isVisible == '1' ? 'visible' : 'invisible';
					Messg += scenario.isActive == '1' ? ', activé' : ', désactivé';
					Messg += scenario.object_id != null ? '' : ', pas dans une pièce';
					Messg += scenario.sendToHomebridge == '1' ? '' : ', pas coché pour Homebridge';
					this.log(Messg);

					scenario.eqType_name = "Scenario";
					scenario.logicalId = "";
					
					this.delAccessory(
						this.createAccessory([], scenario), // create a cached lookalike object for unregistering it
						false, notSentReason(scenario)
					);
					this.log('└─────────');
				}
				
			};
			scenarios.forEach((scenario) => {
				const nbMatter = matterAccessories.length;
				try {
					createScenario(scenario);
				}
				catch(e) {
					matterAccessories.length = nbMatter;
					this.log('└─────────'); // before the error : the plugin gives what is in a block to the equipment having this id
					this.setAside(scenario, e);
				}
			});
			if (this.useMatter && matterAccessories.length) {this.matter.registerAccessories(matterAccessories);}

		}
	}
	catch(e) {
		this.log('error','Erreur de la fonction JeedomScenarios2HomeKitAccessories :',e);
		console.error(e.stack);
	}
};

// -- JeedomDevices2HomeKitAccessories
// -- Desc : Translate JeedomDevices into Homebridge Accessories
// -- Params --
// -- devices : eqLogics from jeedom
// -- Return : nothing
JeedomPlatform.prototype.JeedomDevices2HomeKitAccessories = function(devices) {
	try{
		if (devices) {
			devices.sort((a, b) => {
				// reorder by room name asc and name asc
				const aC = this.rooms[a.object_id] + a.name;
				const bC = this.rooms[b.object_id] + b.name;
				return aC.localeCompare(bC);
			});
			
			const createDevice = (device) => {
				if (// device.isVisible == '1' && 
					device.isEnable == '1' &&
					device.object_id != null && 
					device.sendToHomebridge != '0') {

					this.AccessoireCreateHomebridge(device);
				}
				else
				{
					this.log('debug','eqLogic > '+JSON.stringify(device).replace("\n",''));
					this.log('┌──── ' + this.rooms[device.object_id] + ' > ' +device.name+((device.pseudo)?' > pseudo: '+device.pseudo:'')+' ('+device.id+')');
					let Messg= '│ Accessoire ';
					Messg += device.isVisible == '1' ? 'visible' : 'invisible';
					Messg += device.isEnable == '1' ? ', activé' : ', désactivé';
					Messg += device.object_id != null ? '' : ', pas dans une pièce';
					Messg += device.sendToHomebridge != '0' ? '' : ', pas coché pour Homebridge';
					this.log(Messg);

					this.delAccessory(
						this.createAccessory([], device), // create a cached lookalike object for unregistering it
						false, notSentReason(device)
					);
					this.log('└─────────');
				}
				
			};
			devices.forEach((device) => {
				try {
					createDevice(device);
				}
				catch(e) {
					this.setAside(device, e);
					this.log('└─────────');
				}
			});
		}
		let countA=0;
		if(!hasError)
		{
			this.log('┌────RAMASSE-MIETTES─────');
			this.log('│ (Suppression des accessoires qui sont dans le cache mais plus dans jeedom (peut provenir de renommage ou changement de pièce))');
			let hasDeleted = false;
			for (const a in this.accessories) 
			{
				if (this.accessories.hasOwnProperty(a)) {
					if(!this.accessories[a].reviewed && 
						this.accessories[a].displayName) {
						this.log('│ ┌──── Trouvé: '+this.accessories[a].displayName);
						this.delAccessory(this.accessories[a],true,this.goneReason(this.accessories[a]));
						this.log('│ │ Supprimé du cache !');
						this.log('│ └─────────');
						hasDeleted=true;
					}else if(this.accessories[a].reviewed && !this.accessories[a].aside && 
						this.accessories[a].displayName) {countA++;}
				}
			}
			if(!hasDeleted) {this.log('│ Rien à supprimer');}
			if(this.useMatter) {this.matter.sweepStaleCached();} // Matter accessories restored from the Matter cache but not built this run
			this.log('└────────────────────────');
			this.writeHistory();
		}
		else
		{
			this.writeHistory();
			this.log('error','!!! ERREUR DETECTÉE, ON QUITTE HOMEBRIDGE !!!');
			process.exit(1);
		}
		if(this.countAside) {this.log('error',this.countAside+' équipement'+(this.countAside>1 ? 's' : '')+' laissé'+(this.countAside>1 ? 's' : '')+' de côté à cause d\'une erreur à la création, affichée en rouge dans la fenêtre de la pièce (plugin Homebridge)');}
		const endLog = '--== Homebridge est démarré et a intégré '+countA+' accessoire'+ (countA>1 ? 's' : '') +' ! ==--';
		this.log(endLog);
		if(countA >= 150) {this.log('error','!!! ATTENTION !!! Vous avez '+countA+' accessoires + Jeedom et HomeKit en supporte 150 max au total !!');}
		else if(countA >= 140) {this.log('warning','!! Avertissement, vous avez '+countA+' accessoires + Jeedom et HomeKit en supporte 150 max au total !!');}
		
		this.log('debug','==START POLLING==');		
		this.startPollingUpdate();
	}
	catch(e){
		this.log('error','Erreur de la fonction JeedomDevices2HomeKitAccessories :',e);
		console.error(e.stack);
	}
};

// -- AccessoireCreateHomebridge
// -- Desc : Prepare the service list
// -- Params --
// -- device : eqLogics from jeedom (and cmd's)
// -- Return : nothing
JeedomPlatform.prototype.AccessoireCreateHomebridge = function(device) {
	let eqLogic = device;
	let opened = false; // its block in the creation log
	var createdAccessory;
	try {
		eqLogic = this.jeedomClient.ParseGenericType(device);
		var HBservices = [];
		var HBservice = null;	
		const eqServicesCopy = eqLogic.services;
		var matterAccessories = [];
		const matterButtons = []; // buttons of the equipment, grouped in one Matter accessory
		this.log('debug','eqLogic > '+JSON.stringify(eqLogic).replace("\n",''));
		this.log('┌──── ' + this.rooms[eqLogic.object_id] + ' > ' + eqLogic.name +((eqLogic.pseudo)?' > pseudo: '+eqLogic.pseudo:'')+ ' (' + eqLogic.id + ')');
		opened = true;
		eqLogic.origName=eqLogic.name;
		if(eqLogic.pseudo) {
			eqLogic.name = eqLogic.pseudo;
		}
		if (eqLogic.services.light) {
			eqLogic.services.light.forEach((cmd) => {
				if (!cmd.state) {return;}
				let LightType="Switch";
				HBservice = {
					controlService : new Service.Lightbulb(eqLogic.name),
					characteristics : [Characteristic.On],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.state=cmd.state;
				if(eqLogic.OnAfterBrightness) {Serv.OnAfterBrightness=true;}
				if(eqLogic.ignoreOnCommandOnBrightnessChange) {Serv.ignoreOnCommandOnBrightnessChange=true;}

				eqServicesCopy.light.forEach((cmd2) => {
					if (cmd2.on) {
						Serv.actions.on=cmd2.on;
					} else if (cmd2.off) {
						Serv.actions.off=cmd2.off;
					} else if (cmd2.slider) {
						Serv.actions.slider=cmd2.slider;
					} else if (cmd2.setcolor) {
						Serv.actions.setcolor=cmd2.setcolor;
					} else if (cmd2.setcolor_temp) {
						Serv.actions.setcolor_temp=cmd2.setcolor_temp;
					} else if (cmd2.color) {
						Serv.infos.color=cmd2.color;
					} else if (cmd2.color_temp) {
						Serv.infos.color_temp=cmd2.color_temp;
					} else if (cmd2.state_bool) {
						Serv.infos.state_bool=cmd2.state_bool;
					} else if (cmd2.brightness) {
						Serv.infos.brightness=cmd2.brightness;
					}
				});
				if (Serv.actions.on && !Serv.actions.off) {this.log('|warning','Pas de type générique "Action/Lumière OFF"');}
				if (!Serv.actions.on && Serv.actions.off) {this.log('|warning','Pas de type générique "Action/Lumière ON"');}
				if (!Serv.actions.on && !Serv.actions.off) {this.log('|warning','Pas de type générique "Action/Lumière ON" et "Action/Lumière OFF"');}
				if (Serv.infos.color && !Serv.actions.setcolor) {this.log('|warning','Pas de type générique "Action/Lumière Couleur"');}
				if (!Serv.infos.color && Serv.actions.setcolor) {this.log('|warning','Pas de type générique "Info/Lumière Couleur"');}
				if (Serv.infos.color_temp && !Serv.actions.setcolor_temp) {this.log('|warning','Pas de type générique "Action/Lumière Température Couleur"');}
				if (!Serv.infos.color_temp && Serv.actions.setcolor_temp) {this.log('|warning','Pas de type générique "Info/Lumière Température Couleur"');}
				
				if(Serv.actions.slider) {
					if(Serv.actions.slider.configuration && Serv.actions.slider.configuration.maxValue && parseInt(Serv.actions.slider.configuration.maxValue)) {
						Serv.maxBright = parseInt(Serv.actions.slider.configuration.maxValue);
					} else {
						Serv.maxBright = 100; // if not set in Jeedom it's 100
					}
					LightType += '_Slider,'+Serv.maxBright;
					HBservice.characteristics.push(Characteristic.Brightness);
					Serv.addCharacteristic(Characteristic.Brightness);
				} else {
					this.log('|info','La lumière n\'a pas de variateur');
				}
				if(Serv.infos.color) {
					LightType += "_RGB";
					HBservice.characteristics.push(Characteristic.Hue);
					Serv.addCharacteristic(Characteristic.Hue);
					HBservice.characteristics.push(Characteristic.Saturation);
					Serv.addCharacteristic(Characteristic.Saturation);
					Serv.HSBValue = {
						hue : 0,
						saturation : 0,
						brightness : 0,
					};
					Serv.RGBValue = {
						red : 0,
						green : 0,
						blue : 0,
					};
					// Serv.countColorCharacteristics = 0;
					Serv.timeoutIdColorCharacteristics = 0;
				}
				if(Serv.infos.color_temp) {
					LightType += "_Temp";
					const props = {};
					
					if(Serv.actions.setcolor_temp && Serv.actions.setcolor_temp.configuration && Serv.actions.setcolor_temp.configuration.maxValue && Serv.actions.setcolor_temp.configuration.minValue && parseInt(Serv.actions.setcolor_temp.configuration.maxValue) && parseInt(Serv.actions.setcolor_temp.configuration.minValue)) {
						if(parseInt(Serv.actions.setcolor_temp.configuration.maxValue) > 500 && parseInt(Serv.actions.setcolor_temp.configuration.minValue) > 500) { // Kelvin
							// convert to Mired (and take the max value to the min)
							props.minValue = parseInt(1000000/Serv.actions.setcolor_temp.configuration.maxValue);
							props.maxValue = parseInt(1000000/Serv.actions.setcolor_temp.configuration.minValue);
							Serv.colorTempType="kelvin";
							LightType+=Serv.colorTempType;
						} else { // already mired
							props.minValue = parseInt(Serv.actions.setcolor_temp.configuration.minValue);
							props.maxValue = parseInt(Serv.actions.setcolor_temp.configuration.maxValue);
							Serv.colorTempType="mired";
							LightType+=Serv.colorTempType;
						}
					} else {
						this.log('|error','"Action/Lumière Température Couleur" doit avoir un minimum et un maximum !');
						// sans min/max on garde la plage HomeKit par défaut (140 → 500 mireds), 0 → 20000 n'a pas de sens
					}
					const unite = Serv.infos.color_temp.unite ? Serv.infos.color_temp.unite : '';
					if(unite) {props.unit=unite;}
					HBservice.characteristics.push(Characteristic.ColorTemperature);
					Serv.addCharacteristic(Characteristic.ColorTemperature);
					Serv.getCharacteristic(Characteristic.ColorTemperature).setProps(props);
				}

				if(eqLogic.hasAdaptive) {
					if (this.adaptiveLightingSupport()) {
						LightType+='_Adaptive';
					} else {
						eqLogic.hasAdaptive=false;
					}
				}
				
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				this.log('|info','La lumière est du type :',LightType);
				Serv.LightType = LightType;
				Serv.cmd_id = cmd.state.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {
					const matterLight = this.matter.buildLightAccessory(eqLogic, Serv, eqLogic.name);
					if(matterLight) {matterAccessories.push(matterLight);}
				}
				HBservices.push(HBservice);
			});
			if(!HBservice) {
				this.log('|warning','Pas de type générique "Info/Lumière Etat"');
			} else {
				HBservice = null;
			}
		}
		if (eqLogic.services.flap) {
			eqLogic.services.flap.forEach((cmd) => {
				if (!cmd.state && !cmd.stateClosing) {return;}
				HBservice = {
					controlService : new Service.WindowCovering(eqLogic.name),
					characteristics : [Characteristic.CurrentPosition, Characteristic.TargetPosition, Characteristic.PositionState],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				
				if(cmd.stateClosing) {
					Serv.infos.state=cmd.stateClosing;
					if(Serv.infos.state.subType == 'binary') {
						if(Serv.infos.state.display && Serv.infos.state.display.invertBinary) {
							Serv.FlapType="Opening";
						} else {
							Serv.FlapType="Closing";
						}
					} else {
						Serv.FlapType="Closing";
					}
				} else if(cmd.state) {
					Serv.infos.state=cmd.state;
					if(Serv.infos.state.subType == 'binary') {
						if(Serv.infos.state.display && Serv.infos.state.display.invertBinary) {
							Serv.FlapType="Closing";
						} else {
							Serv.FlapType="Opening";
						}
					} else {
						Serv.FlapType="Opening";
					}
				}

				eqServicesCopy.flap.forEach((cmd2) => {
					if (cmd2.up) {
						Serv.actions.up = cmd2.up;
					} else if (cmd2.down) {
						Serv.actions.down = cmd2.down;
					} else if (cmd2.slider) {
						Serv.actions.slider = cmd2.slider;
					} else if (cmd2.HorTiltSlider) {
						Serv.actions.HorTiltSlider = cmd2.HorTiltSlider;
					} else if (cmd2.VerTiltSlider) {
						Serv.actions.VerTiltSlider = cmd2.VerTiltSlider;
					} else if (cmd2.HorTiltState) {
						Serv.infos.HorTiltState = cmd2.HorTiltState;
					} else if (cmd2.VerTiltState) {
						Serv.infos.VerTiltState = cmd2.VerTiltState;
					}
				});
				if(Serv.actions.up && !Serv.actions.down) {this.log('|warning','Pas de type générique "Action/Volet Bouton Descendre"');}
				if(!Serv.actions.up && Serv.actions.down) {this.log('|warning','Pas de type générique "Action/Volet Bouton Monter"');}
				if(!Serv.actions.up && !Serv.actions.down) {this.log('|warning','Pas de type générique "Action/Volet Bouton Descendre" et "Action/Volet Bouton Monter"');}
				if(!Serv.actions.up && !Serv.actions.down && !Serv.actions.slider) {this.log('|warning','Pas de type générique "Action/Volet Bouton Slider" et "Action/Volet Bouton Monter" et "Action/Volet Bouton Descendre"');}
				if(Serv.actions.HorTiltSlider && !Serv.infos.HorTiltState) {this.log('|warning','Pas de type générique "Info/Volet Etat Inclinaison Horizontale" malgré l\'action "Action/Volet Slider Inclinaison Horizontale"');}
				if(Serv.actions.VerTiltSlider && !Serv.infos.VerTiltState) {this.log('|warning','Pas de type générique "Info/Volet Etat Inclinaison Verticale" malgré l\'action "Action/Volet Slider Inclinaison Verticale"');}
				if(!Serv.actions.HorTiltSlider && Serv.infos.HorTiltState) {this.log('|warning','Pas de type générique "Action/Volet Slider Inclinaison Horizontale" malgré l\'état "Info/Volet Etat Inclinaison Horizontale"');}
				if(!Serv.actions.VerTiltSlider && Serv.infos.VerTiltState) {this.log('|warning','Pas de type générique "Action/Volet Slider Inclinaison Verticale" malgré l\'état "Info/Volet Etat Inclinaison Verticale"');}
				Serv.minValue=0;
				if(Serv.infos.state.subType == 'binary') {
					Serv.maxValue=1;
					// Serv.getCharacteristic(Characteristic.TargetPosition).setProps({minStep:1});
				} else {
					Serv.maxValue=100;	
				}
				if(Serv.actions.slider) {
					if(Serv.actions.slider.configuration && Serv.actions.slider.configuration.maxValue && parseInt(Serv.actions.slider.configuration.maxValue)) {
						Serv.maxValue = parseInt(Serv.actions.slider.configuration.maxValue);
					}
					if(Serv.actions.slider.configuration && Serv.actions.slider.configuration.minValue && parseInt(Serv.actions.slider.configuration.minValue)) {
						Serv.minValue = parseInt(Serv.actions.slider.configuration.minValue);
					}
				}
				if(Serv.actions.HorTiltSlider) {
					const props = {};
					if(Serv.actions.HorTiltSlider.configuration && Serv.actions.HorTiltSlider.configuration.maxValue && parseInt(Serv.actions.HorTiltSlider.configuration.maxValue)) {
						props.maxValue = parseInt(Serv.actions.HorTiltSlider.configuration.maxValue);
					} else {
						props.maxValue = 90;
					}
					if(Serv.actions.HorTiltSlider.configuration && Serv.actions.HorTiltSlider.configuration.minValue && parseInt(Serv.actions.HorTiltSlider.configuration.minValue)) {
						props.minValue = parseInt(Serv.actions.HorTiltSlider.configuration.minValue);
					} else {
						props.minValue = 0;
					}
					HBservice.characteristics.push(Characteristic.CurrentHorizontalTiltAngle);
					Serv.addCharacteristic(Characteristic.CurrentHorizontalTiltAngle);
					Serv.getCharacteristic(Characteristic.CurrentHorizontalTiltAngle).setProps(props);
					
					HBservice.characteristics.push(Characteristic.TargetHorizontalTiltAngle);
					Serv.addCharacteristic(Characteristic.TargetHorizontalTiltAngle);
					Serv.getCharacteristic(Characteristic.TargetHorizontalTiltAngle).setProps(props);
					this.log('|debug','Horizontal Slider props :'+JSON.stringify(props)+'/'+JSON.stringify(Serv.actions.HorTiltSlider.configuration));
				}
				
				if(Serv.actions.VerTiltSlider) {
					const props = {};
					if(Serv.actions.VerTiltSlider.configuration && Serv.actions.VerTiltSlider.configuration.maxValue && parseInt(Serv.actions.VerTiltSlider.configuration.maxValue)) {
						props.maxValue = parseInt(Serv.actions.VerTiltSlider.configuration.maxValue);
					} else {
						props.maxValue = 90;
					}
					if(Serv.actions.VerTiltSlider.configuration && Serv.actions.VerTiltSlider.configuration.minValue && parseInt(Serv.actions.VerTiltSlider.configuration.minValue)) {
						props.minValue = parseInt(Serv.actions.VerTiltSlider.configuration.minValue);
					} else {
						props.minValue = 0;
					}	
					HBservice.characteristics.push(Characteristic.CurrentVerticalTiltAngle);
					Serv.addCharacteristic(Characteristic.CurrentVerticalTiltAngle);
					Serv.getCharacteristic(Characteristic.CurrentVerticalTiltAngle).setProps(props);
					
					HBservice.characteristics.push(Characteristic.TargetVerticalTiltAngle);
					Serv.addCharacteristic(Characteristic.TargetVerticalTiltAngle);
					Serv.getCharacteristic(Characteristic.TargetVerticalTiltAngle).setProps(props);
					this.log('|debug','Vertical Slider props :'+JSON.stringify(props)+'/'+JSON.stringify(Serv.actions.VerTiltSlider.configuration));
				}
				
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				Serv.cmd_id = Serv.infos.state.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {matterAccessories.push(this.matter.buildCoveringAccessory(eqLogic, Serv, eqLogic.name));}

				HBservices.push(HBservice);
			});
			if(!HBservice) {
				this.log('|warning','Pas de type générique "Info/Volet Etat" ou "Info/Volet Etat Fermeture" on regarde s\'il y a uniquement les boutons...');
				eqLogic.services.flap.forEach((cmd) => {
					if (cmd.up) {
						const SwitchName=cmd.up.name;
						HBservice = {
							controlService : new Service.Switch(SwitchName),
							characteristics : [Characteristic.On],
						};
						const Serv = HBservice.controlService;
						Serv.eqLogic=eqLogic;
						Serv.actions={};
						Serv.infos={};
						Serv.actions.Push = cmd.up;
						Serv.getCharacteristic(Characteristic.On).displayName = SwitchName;
						
						Serv.ConfiguredName=SwitchName;
						HBservice.characteristics.push(Characteristic.ConfiguredName);
						Serv.addCharacteristic(Characteristic.ConfiguredName);
						Serv.getCharacteristic(Characteristic.ConfiguredName).setValue(SwitchName);
						
						// add Active, Tampered and Defect Characteristics if needed
						HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
						
						Serv.cmd_id = cmd.up.id;
						Serv.eqID = eqLogic.id;
						Serv.subtype = Serv.subtype || '';
						Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
						if(this.useMatter) {matterAccessories.push(this.matter.buildPushAccessory(eqLogic, Serv, eqLogic.name+' '+SwitchName));}
						HBservices.push(HBservice);
					} else if (cmd.down) {
						const SwitchName=cmd.down.name;
						HBservice = {
							controlService : new Service.Switch(SwitchName),
							characteristics : [Characteristic.On],
						};
						const Serv = HBservice.controlService;
						Serv.eqLogic=eqLogic;
						Serv.actions={};
						Serv.infos={};
						Serv.actions.Push = cmd.down;
						Serv.getCharacteristic(Characteristic.On).displayName = SwitchName;
						
						Serv.ConfiguredName=SwitchName;
						HBservice.characteristics.push(Characteristic.ConfiguredName);
						Serv.addCharacteristic(Characteristic.ConfiguredName);
						Serv.getCharacteristic(Characteristic.ConfiguredName).setValue(SwitchName);
						
						// add Active, Tampered and Defect Characteristics if needed
						HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
						
						Serv.cmd_id = cmd.down.id;
						Serv.eqID = eqLogic.id;
						Serv.subtype = Serv.subtype || '';
						Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
						if(this.useMatter) {matterAccessories.push(this.matter.buildPushAccessory(eqLogic, Serv, eqLogic.name+' '+SwitchName));}
						HBservices.push(HBservice);
					} else if (cmd.stop) {
						const SwitchName=cmd.stop.name;
						HBservice = {
							controlService : new Service.Switch(SwitchName),
							characteristics : [Characteristic.On],
						};
						const Serv = HBservice.controlService;
						Serv.eqLogic=eqLogic;
						Serv.actions={};
						Serv.infos={};
						Serv.actions.Push = cmd.stop;
						Serv.getCharacteristic(Characteristic.On).displayName = SwitchName;
						
						Serv.ConfiguredName=SwitchName;
						HBservice.characteristics.push(Characteristic.ConfiguredName);
						Serv.addCharacteristic(Characteristic.ConfiguredName);
						Serv.getCharacteristic(Characteristic.ConfiguredName).setValue(SwitchName);
						
						// add Active, Tampered and Defect Characteristics if needed
						HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
						
						Serv.cmd_id = cmd.stop.id;
						Serv.eqID = eqLogic.id;
						Serv.subtype = Serv.subtype || '';
						Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
						if(this.useMatter) {matterAccessories.push(this.matter.buildPushAccessory(eqLogic, Serv, eqLogic.name+' '+SwitchName));}
						HBservices.push(HBservice);
					}
				});
				if(!HBservice) {
					this.log('|warning','Pas de type générique "Action/Volet Bouton Monter" ou "Action/Volet Bouton Descendre" ou "Action/Volet Bouton Stop"');
				} else {
					HBservice = null;
				}
			} else {
				HBservice = null;
			}
		}
		if (eqLogic.services.windowMoto) {
			eqLogic.services.windowMoto.forEach((cmd) => {
				if (!cmd.state) {return;}
				HBservice = {
					controlService : new Service.Window(eqLogic.name),
					characteristics : [Characteristic.CurrentPosition, Characteristic.TargetPosition, Characteristic.PositionState],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.state=cmd.state;

				eqServicesCopy.windowMoto.forEach((cmd2) => {
					if (cmd2.up) {
						Serv.actions.up = cmd2.up;
					} else if (cmd2.down) {
						Serv.actions.down = cmd2.down;
					} else if (cmd2.slider) {
						Serv.actions.slider = cmd2.slider;
					}
				});
				Serv.maxValue = 100; // if not set in Jeedom it's 100
				Serv.minValue = 0; // if not set in Jeedom it's 0
				if(Serv.actions.up && !Serv.actions.down) {this.log('|warning','Pas de type générique "Action/Fenêtre Motorisée Descendre"');}
				if(!Serv.actions.up && Serv.actions.down) {this.log('|warning','Pas de type générique "Action/Fenêtre Motorisée Monter"');}
				if(!Serv.actions.up && !Serv.actions.down) {this.log('|warning','Pas de type générique "Action/Fenêtre Motorisée Descendre" et "Action/Fenêtre Motorisée Monter"');}
				if(!Serv.actions.up && !Serv.actions.down && !Serv.actions.slider) {this.log('|warning','Pas de type générique "Action/Fenêtre Motorisée Slider" et "Action/Fenêtre Motorisée Monter" et "Action/Fenêtre Motorisée Descendre"');}
				if(Serv.actions.slider) {
					if(Serv.actions.slider.configuration && Serv.actions.slider.configuration.maxValue && parseInt(Serv.actions.slider.configuration.maxValue)) {
						Serv.maxValue = parseInt(Serv.actions.slider.configuration.maxValue);
					}
					if(Serv.actions.slider.configuration && Serv.actions.slider.configuration.minValue && parseInt(Serv.actions.slider.configuration.minValue)) {
						Serv.minValue = parseInt(Serv.actions.slider.configuration.minValue);
					}
				}
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				Serv.cmd_id = cmd.state.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;

				if(this.useMatter) {matterAccessories.push(this.matter.buildClosureAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
			});
			if(!HBservice) {
				this.log('|warning','Pas de type générique "Info/Fenêtre Motorisée Etat"');
			} else {
				HBservice = null;
			}
		}
		if (eqLogic.services.energy) {
			eqLogic.services.energy.forEach((cmd) => {
				if (!cmd.state) {return;}
				HBservice = {
					controlService : new Service.Outlet(eqLogic.name),
					characteristics : [Characteristic.On, Characteristic.OutletInUse],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.state=cmd.state;
				eqServicesCopy.energy.forEach((cmd2) => {
					if (cmd2.on) {
						Serv.actions.on = cmd2.on;
					} else if (cmd2.off) {
						Serv.actions.off = cmd2.off;
					} else if (cmd2.inuse) {
						Serv.infos.inuse = cmd2.inuse;
					}
				});
				if(!Serv.actions.on) {this.log('|warning','Pas de type générique "Action/Prise Bouton On"');}
				if(!Serv.actions.off) {this.log('|warning','Pas de type générique "Action/Prise Bouton Off"');}
				// Test for AdminOnlyAccess, state need to have OwnerOnly attribute to True ou 1
				if(Serv.infos.state.OwnerOnly) {Serv.getCharacteristic(Characteristic.On).setProps({adminOnlyAccess: [Access.WRITE]});}
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);

				Serv.cmd_id = cmd.state.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {
					if(eqLogic.services.power) {
						eqLogic.services.power.forEach((cmd2) => {
							if (cmd2.power) {Serv.infos.power = cmd2.power;}
						});
					}
					if(eqLogic.services.consumption) {
						eqLogic.services.consumption.forEach((cmd2) => {
							if (cmd2.consumption) {Serv.infos.consumption = cmd2.consumption;}
						});
					}
					if(eqLogic.services.production) {
						eqLogic.services.production.forEach((cmd2) => {
							if (cmd2.production) {Serv.infos.production = cmd2.production;}
						});
					}
					matterAccessories.push(this.matter.buildOnOffAccessory(eqLogic, Serv, eqLogic.name));
					// eqLogic.matterServ = Serv;
					Object.defineProperty(eqLogic, 'matterServ', {value: Serv, enumerable: false, writable: true, configurable: true});
				}
				HBservices.push(HBservice);
			});
			if(!HBservice) {
				this.log('|warning','Pas de type générique "Info/Prise Etat"');
			} else {
				HBservice = null;
			}
		}
		if (eqLogic.services.faucet) {
			eqLogic.services.faucet.forEach((cmd) => {
				if (!cmd.state) {return;}
				HBservice = {
					controlService : new Service.Valve(eqLogic.name),
					characteristics : [Characteristic.Active,Characteristic.InUse,Characteristic.ValveType],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.state=cmd.state;
				Serv.getCharacteristic(Characteristic.ValveType).setValue(Characteristic.ValveType.WATER_FAUCET);
				Serv.ValveType=Characteristic.ValveType.WATER_FAUCET;
				eqServicesCopy.faucet.forEach((cmd2) => {
					if (cmd2.on) {
						Serv.actions.on = cmd2.on;
					} else if (cmd2.off) {
						Serv.actions.off = cmd2.off;
					}
				});
				if(!Serv.actions.on) {this.log('|warning','Pas de type générique "Action/Robinet Bouton On"');}
				if(!Serv.actions.off) {this.log('|warning','Pas de type générique "Action/Robinet Bouton Off"');}
				
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				Serv.cmd_id = cmd.state.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {matterAccessories.push(this.matter.buildValveAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
			});
			if(!HBservice) {
				this.log('|warning','Pas de type générique "Info/Robinet Etat"');
			} else {
				HBservice = null;
			}
		}
		if (eqLogic.services.irrigation) {
			eqLogic.services.irrigation.forEach((cmd) => {
				if (!cmd.state) {return;}
				HBservice = {
					controlService : new Service.Valve(eqLogic.name),
					characteristics : [Characteristic.Active,Characteristic.InUse,Characteristic.ValveType],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.state=cmd.state;
				Serv.getCharacteristic(Characteristic.ValveType).setValue(Characteristic.ValveType.IRRIGATION);
				Serv.ValveType=Characteristic.ValveType.IRRIGATION;
				eqServicesCopy.irrigation.forEach((cmd2) => {
					if (cmd2.on) {
						Serv.actions.on = cmd2.on;
					} else if (cmd2.off) {
						Serv.actions.off = cmd2.off;
					}
				});
				if(!Serv.actions.on) {this.log('|warning','Pas de type générique "Action/Irrigation Bouton On"');}
				if(!Serv.actions.off) {this.log('|warning','Pas de type générique "Action/Irrigation Bouton Off"');}
				
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				Serv.cmd_id = cmd.state.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {matterAccessories.push(this.matter.buildValveAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
			});
			if(!HBservice) {
				this.log('|warning','Pas de type générique "Info/Irrigation Etat"');
			} else {
				HBservice = null;
			}
		}
		if (eqLogic.services.valve) {
			eqLogic.services.valve.forEach((cmd) => {
				if (!cmd.state) {return;}
				HBservice = {
					controlService : new Service.Valve(eqLogic.name),
					characteristics : [Characteristic.Active,Characteristic.InUse,Characteristic.ValveType],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.state=cmd.state;
				Serv.getCharacteristic(Characteristic.ValveType).setValue(Characteristic.ValveType.GENERIC_VALVE);
				Serv.ValveType=Characteristic.ValveType.GENERIC_VALVE;
				eqServicesCopy.valve.forEach((cmd2) => {
					if (cmd2.on) {
						Serv.actions.on = cmd2.on;
					} else if (cmd2.off) {
						Serv.actions.off = cmd2.off;
					} else if (cmd2.setDuration) {
						Serv.actions.setDuration = cmd2.setDuration;
					} else if (cmd2.remainingDuration) {
						Serv.infos.remainingDuration = cmd2.remainingDuration;
					}
				});
				if(!Serv.actions.on) {this.log('|warning','Pas de type générique "Action/Valve générique Bouton On"');}
				if(!Serv.actions.off) {this.log('|warning','Pas de type générique "Action/Valve générique Bouton Off"');}
				
				if(Serv.actions.setDuration) {
					HBservice.characteristics.push(Characteristic.SetDuration);
					Serv.addOptionalCharacteristic(Characteristic.SetDuration);
				}
				if(Serv.infos.remainingDuration) {
					HBservice.characteristics.push(Characteristic.RemainingDuration);
					Serv.addOptionalCharacteristic(Characteristic.RemainingDuration);
				}
				
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				Serv.cmd_id = cmd.state.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {matterAccessories.push(this.matter.buildValveAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
			});
			if(!HBservice) {
				this.log('|warning','Pas de type générique "Info/Valve générique Etat"');
			} else {
				HBservice = null;
			}
		}
		if (eqLogic.services.fan) {
			eqLogic.services.fan.forEach((cmd) => {
				if (!cmd.state) {return;}
				let FanType="Switch";
				let maxPower;
				HBservice = {
					controlService : new Service.Fan(eqLogic.name),
					characteristics : [Characteristic.On],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.state=cmd.state;

				eqServicesCopy.fan.forEach((cmd2) => {
					if (cmd2.on) {
						Serv.actions.on=cmd2.on;
					} else if (cmd2.off) {
						Serv.actions.off=cmd2.off;
					} else if (cmd2.slider) {
						Serv.actions.slider=cmd2.slider;
					}
				});
				if (Serv.actions.on && !Serv.actions.off) {this.log('|warning','Pas de type générique "Action/Ventilateur OFF"');}
				if (!Serv.actions.on && Serv.actions.off) {this.log('|warning','Pas de type générique "Action/Ventilateur ON"');}
				if (!Serv.actions.on && !Serv.actions.off) {this.log('|warning','Pas de type générique "Action/Ventilateur ON" et "Action/Ventilateur OFF"');}
				
				if(Serv.actions.slider) {
					if(Serv.actions.slider.configuration && Serv.actions.slider.configuration.maxValue && parseInt(Serv.actions.slider.configuration.maxValue)) {
						maxPower = parseInt(Serv.actions.slider.configuration.maxValue);
					} else {
						maxPower = 100; // if not set in Jeedom it's 100
					}
					FanType += "_Slider";
					HBservice.characteristics.push(Characteristic.RotationSpeed);
					Serv.addCharacteristic(Characteristic.RotationSpeed);
				} else {
					this.log('|info','Le ventilateur n\'a pas de variateur');
				}
				
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				this.log('|info','Le ventilateur est du type :',FanType+((maxPower)?','+maxPower:''));
				Serv.FanType = FanType;
				Serv.maxPower = maxPower;
				Serv.cmd_id = cmd.state.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {matterAccessories.push(this.matter.buildFanAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
			});
			if(!HBservice) {
				this.log('|warning','Pas de type générique "Info/Ventilateur Etat"');
			} else {
				HBservice = null;
			}
		}		
		if (eqLogic.services.Switch) {
			eqLogic.services.Switch.forEach((cmd) => {
				if (!cmd.state) {return;}
				let SwitchName = eqLogic.name;
				if(cmd.state.generic_type == 'CAMERA_RECORD_STATE' || (cmd.state.generic_type == 'SWITCH_STATE' && eqLogic.numSwitches>1)) {
					this.log('|debug',"Switchs multiples dans même équipement, il y en a "+eqLogic.numSwitches);
					SwitchName=cmd.state.name;
				}
				HBservice = {
					controlService : new Service.Switch(SwitchName),
					characteristics : [Characteristic.On],
				};
				const Serv = HBservice.controlService;
				if(cmd.state.generic_type == 'CAMERA_RECORD_STATE' || (cmd.state.generic_type == 'SWITCH_STATE' && eqLogic.numSwitches>1)) {
					this.log('|debug',"Nom du switch (multi) : "+SwitchName);
					Serv.getCharacteristic(Characteristic.On).displayName = SwitchName;
					
					Serv.ConfiguredName=SwitchName;
					HBservice.characteristics.push(Characteristic.ConfiguredName);
					Serv.addCharacteristic(Characteristic.ConfiguredName);
					Serv.getCharacteristic(Characteristic.ConfiguredName).setValue(SwitchName);
				}
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.state=cmd.state;
				eqServicesCopy.Switch.forEach((cmd2) => {
					if (cmd2.on) {
						if(Serv.infos.state.generic_type == 'SWITCH_STATE' && eqLogic.numSwitches>1) {
							if(cmd2.on.value == cmd.state.id) {
								Serv.actions.on = cmd2.on;
							}
						} else {
							Serv.actions.on = cmd2.on;
						}
					} else if (cmd2.off) {
						if(Serv.infos.state.generic_type == 'SWITCH_STATE' && eqLogic.numSwitches>1) {
							if(cmd2.off.value == cmd.state.id) {
								Serv.actions.off = cmd2.off;
							}
						} else {
							Serv.actions.off = cmd2.off;
						}
					}
				});
				if(Serv.infos.state.generic_type == 'SWITCH_STATE' && eqLogic.numSwitches>1) {
					// plusieurs interrupteurs : chaque action est rattachée à son état par son champ Valeur, pas par l'ordre
					const stateIds = eqServicesCopy.Switch.filter((c) => c.state).map((c) => String(c.state.id));
					const unlinked = (kind) => eqServicesCopy.Switch.filter((c) => c[kind] && !stateIds.includes(String(c[kind].value || ''))).map((c) => '"' + c[kind].name + '"');
					['on','off'].forEach((kind) => {
						if(Serv.actions[kind]) {return;}
						const label = (kind == 'on' ? 'On' : 'Off');
						const orphans = unlinked(kind);
						this.log('|warning','Pas d\'action "Interrupteur Bouton '+label+'" liée à l\'état "'+cmd.state.name+'" : avec plusieurs interrupteurs dans l\'équipement, chaque action On/Off doit avoir son état dans son champ Valeur'+(orphans.length ? ' (action '+label+' sans état : '+orphans.join(', ')+')' : ''));
					});
				} else {
					if(!Serv.actions.on) {this.log('|warning','Pas de type générique "Action/Interrupteur Bouton On"');}
					if(!Serv.actions.off) {this.log('|warning','Pas de type générique "Action/Interrupteur Bouton Off"');}
				}

				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);

				Serv.cmd_id = cmd.state.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {matterAccessories.push(this.matter.buildOnOffAccessory(eqLogic, Serv, SwitchName));}
				
				if(this.fakegato && !eqLogic.hasLogging) {
					// HBservice.characteristics.push(Characteristic.Sensitivity,Characteristic.Duration,Characteristic.LastActivation);

					// eqLogic.loggingService = {type:"motion", options:{storage:'googleDrive',folder:'fakegato',keyPath:'/home/pi/.homebridge/'},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};
					eqLogic.loggingService = {type:"switch", options:{storage:'fs',path:this.pathHomebridgeConf},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};

					eqLogic.hasLogging=true;
				}
				
				HBservices.push(HBservice);
			});
			if(!HBservice) {
				this.log('|warning','Pas de type générique "Info/Interrupteur Etat"');
			} else {
				HBservice = null;
			}
		}	
		if (eqLogic.services.Push) {
			eqLogic.services.Push.forEach((cmd) => {
				if (!cmd.Push || cmd.Push.subType != 'other') {return;}
				const SwitchName=cmd.Push.name;
				HBservice = {
					controlService : new Service.Switch(SwitchName),
					characteristics : [Characteristic.On,Characteristic.ConfiguredName],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.actions.Push = cmd.Push;
				Serv.getCharacteristic(Characteristic.On).displayName = SwitchName;
				
				Serv.ConfiguredName=SwitchName;
				Serv.addCharacteristic(Characteristic.ConfiguredName);
				Serv.getCharacteristic(Characteristic.ConfiguredName).setValue(SwitchName);
				
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				Serv.cmd_id = cmd.Push.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {matterAccessories.push(this.matter.buildPushAccessory(eqLogic, Serv, SwitchName));}
				HBservices.push(HBservice);
			});
			if(!HBservice) {
				this.log('|warning','La Commande Action associée doit être du type "Autre"');
			} else {
				HBservice = null;
			}
		}		
		if (eqLogic.services.Doorbell) {
			eqLogic.services.Doorbell.forEach((cmd) => {
				if (!cmd.Button) {return;}
				const DoorbellName=cmd.Button.name;
				HBservice = {
					controlService : new Service.Doorbell(DoorbellName),
					characteristics : [Characteristic.ProgrammableSwitchEvent,Characteristic.ConfiguredName],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.type='Doorbell'; // Mark as doorbell for proper handling

				// Configure infos.Single with the button command for GetState handling
				Serv.infos.Single = cmd.Button;

				Serv.getCharacteristic(Characteristic.ProgrammableSwitchEvent).displayName = DoorbellName;

				Serv.ConfiguredName=DoorbellName;
				Serv.addCharacteristic(Characteristic.ConfiguredName);
				Serv.getCharacteristic(Characteristic.ConfiguredName).setValue(DoorbellName);

				// Set valid values for the ProgrammableSwitchEvent (doorbell only supports single press)
				Serv.getCharacteristic(Characteristic.ProgrammableSwitchEvent).setProps({validValues:[Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS]});

				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);

				Serv.cmd_id = cmd.Button.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {matterButtons.push({Serv, name: DoorbellName});}
				HBservices.push(HBservice);
			});
			if(!HBservice) {
				this.log('|warning','La Commande Action associée doit être du type "Autre"');
			} else {
				HBservice = null;
			}
		}	
		const powerMonitors = [];
		if (eqLogic.services.power) {
			eqLogic.services.power.forEach((cmd) => {
				if (!cmd.power) {return;}
				HBservice = {
					controlService : new Service.PowerMonitor(eqLogic.name),
					characteristics : [Characteristic.CurrentPowerConsumption, Characteristic.TotalPowerConsumption],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.power=cmd.power;
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				if(eqServicesCopy.consumption) {
					eqServicesCopy.consumption.forEach((cmd2) => {
						if (cmd2.consumption) {
							Serv.infos.consumption=cmd2.consumption;
						}
					});
				}
				if(eqServicesCopy.production) { // no HomeKit characteristic, kept so that its updates reach the Matter exported energy
					eqServicesCopy.production.forEach((cmd2) => {
						if (cmd2.production) {
							Serv.infos.production=cmd2.production;
						}
					});
				}
				
				Serv.cmd_id = cmd.power.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.fakegato && !eqLogic.hasLogging) {
					// HBservice.characteristics.push(Characteristic.ResetTotal);
					eqLogic.loggingService = {type:"energy", options:{storage:'fs',path:this.pathHomebridgeConf},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};

					eqLogic.hasLogging=true;
				}
				if(this.useMatter) {powerMonitors.push(Serv);}
				HBservices.push(HBservice);
				HBservice = null;
			});
		}
		if (eqLogic.services.battery) {
			eqLogic.services.battery.forEach((cmd) => {
				if (!cmd.battery) {return;}
				HBservice = {
					controlService : new Service.Battery(eqLogic.name),
					characteristics : [Characteristic.BatteryLevel,Characteristic.ChargingState,Characteristic.StatusLowBattery],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.battery=cmd.battery;
				Serv.infos.batteryCharging=cmd.batteryCharging || {id:'NOT'};
				eqServicesCopy.battery.forEach((cmd2) => {
					if (cmd2.batteryCharging) {
						Serv.infos.batteryCharging=cmd2.batteryCharging;
					} else {
						Serv.infos.batteryCharging={id:'NOT'};
					}
				});
				Serv.cmd_id = cmd.battery.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				HBservices.push(HBservice);
				HBservice = null;
			});
		}
		if (eqLogic.services.Noise) {
			eqLogic.services.Noise.forEach((cmd) => {
				if (!cmd.Noise) {return;}
				HBservice = {
					controlService : new Service.NoiseSensor(eqLogic.name),
					characteristics : [Characteristic.NoiseLevel,Characteristic.NoiseQuality],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.Noise=cmd.Noise;
				
				if(cmd.Noise.subType=='numeric') {
					Serv.levelNum=[];		
					Serv.levelNum[Characteristic.NoiseQuality.SILENT]=50;
					Serv.levelNum[Characteristic.NoiseQuality.CALM]=65;
					Serv.levelNum[Characteristic.NoiseQuality.LIGHTLYNOISY]=70;
					Serv.levelNum[Characteristic.NoiseQuality.NOISY]=80;
					Serv.levelNum[Characteristic.NoiseQuality.TOONOISY]=100;
				} else {
					Serv.levelTxt=[];		
					Serv.levelTxt[Characteristic.NoiseQuality.SILENT]="Silencieux";
					Serv.levelTxt[Characteristic.NoiseQuality.CALM]="Calme";
					Serv.levelTxt[Characteristic.NoiseQuality.LIGHTLYNOISY]="Légèrement Bruyant";
					Serv.levelTxt[Characteristic.NoiseQuality.NOISY]="Bruyant";
					Serv.levelTxt[Characteristic.NoiseQuality.TOONOISY]="Trop Bruyant";
				}
				
				Serv.cmd_id = cmd.Noise.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = 'Noise';
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				const uniteNoise = Serv.infos.Noise.unite ? Serv.infos.Noise.unite : '';
				if(uniteNoise) {
					const propsNoise = {};
					propsNoise.unit=uniteNoise;
					Serv.getCharacteristic(Characteristic.NoiseLevel).setProps(propsNoise);
				}
				
				HBservices.push(HBservice);
				HBservice = null;
			});
		}		
		if (eqLogic.services.CO) {
			// CO_ALARM = alarme binaire, CO = niveau en ppm. Un capteur par alarme (le niveau ppm sur le premier),
			// sans alarme un capteur par niveau ppm, l'alarme étant alors déduite du seuil CO_ALARM_THRESHOLD_PPM.
			const coAlarms = eqLogic.services.CO.filter((cmd) => cmd.COalarm).map((cmd) => cmd.COalarm);
			const coLevels = eqLogic.services.CO.filter((cmd) => cmd.CO).map((cmd) => cmd.CO);
			const coSensors = (coAlarms.length) ? coAlarms.map((alarm, i) => ({alarm, level: (i === 0) ? coLevels[0] : undefined})) : coLevels.map((level) => ({level}));
			coSensors.forEach(({alarm, level}) => {
				HBservice = {
					controlService : new Service.CarbonMonoxideSensor(eqLogic.name),
					characteristics : [Characteristic.CarbonMonoxideDetected],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				if(alarm) {Serv.infos.COalarm=alarm;}
				if(level) {
					Serv.infos.CO=level;
					HBservice.characteristics.push(Characteristic.CarbonMonoxideLevel);
					Serv.addCharacteristic(Characteristic.CarbonMonoxideLevel);
				}
				
				Serv.cmd_id = (alarm || level).id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = 'CO';
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
									
				if(this.useMatter) {matterAccessories.push(this.matter.buildCOAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
				HBservice = null;
			});
		}			
		if (eqLogic.services.CO2) {
			eqLogic.services.CO2.forEach((cmd) => {
				if (!cmd.CO2) {return;}
				HBservice = {
					controlService : new Service.AirQualitySensor(eqLogic.name),
					characteristics : [Characteristic.AirQuality,Characteristic.CarbonDioxideLevel,Characteristic.CarbonDioxideDetected],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.CO2=cmd.CO2;
				
				if(cmd.CO2.subType=='numeric') {
					Serv.levelNum=[];		
					Serv.levelNum[Characteristic.AirQuality.EXCELLENT]=900;// 700
					Serv.levelNum[Characteristic.AirQuality.GOOD]=1150;// 1100
					Serv.levelNum[Characteristic.AirQuality.FAIR]=1400;// 1600
					Serv.levelNum[Characteristic.AirQuality.INFERIOR]=1600;// 2100
					Serv.levelNum[Characteristic.AirQuality.POOR]=100000;
				} else {
					Serv.levelTxt=[];		
					Serv.levelTxt[Characteristic.AirQuality.EXCELLENT]="Excellent";
					Serv.levelTxt[Characteristic.AirQuality.GOOD]="Bon";
					Serv.levelTxt[Characteristic.AirQuality.FAIR]="Moyen";
					Serv.levelTxt[Characteristic.AirQuality.INFERIOR]="Inférieur";
					Serv.levelTxt[Characteristic.AirQuality.POOR]="Faible";
				}
				
				Serv.cmd_id = cmd.CO2.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = 'CO2';
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				const uniteCO2 = Serv.infos.CO2.unite ? Serv.infos.CO2.unite : '';
				if(uniteCO2) {
					const propsCO2 = {};
					propsCO2.unit=uniteCO2;
					Serv.getCharacteristic(Characteristic.CarbonDioxideLevel).setProps(propsCO2);
				}
				
				if(this.fakegato && !eqLogic.hasLogging) {
					HBservice.characteristics.push(Characteristic.PPM);
					Serv.addCharacteristic(Characteristic.PPM);
					const unite = Serv.infos.CO2.unite ? Serv.infos.CO2.unite : '';
					if(unite) {
						const props = {};
						props.unit=unite;
						Serv.getCharacteristic(Characteristic.PPM).setProps(props);
					}
					HBservice.characteristics.push(Characteristic.AQExtraCharacteristic);
					Serv.addCharacteristic(Characteristic.AQExtraCharacteristic);

					eqLogic.loggingService ={type:"room", options:{storage:'fs',path:this.pathHomebridgeConf},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};
					eqLogic.hasLogging=true;
				}
				
				if(this.useMatter) {matterAccessories.push(this.matter.buildAirQualityAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
				HBservice = null;
			});
		}
		if (eqLogic.services.AirQualityCustom) {
			eqLogic.services.AirQualityCustom.forEach((cmd) => {
				if (!cmd.Index) {return;}
				HBservice = {
					controlService : new Service.AirQualitySensor(eqLogic.name),
					characteristics : [Characteristic.AirQuality],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.Index=cmd.Index;
				
				// numérique, ou texte qui contient un nombre (certains plugins créent l'indice en info/autre) : la valeur est lue avec parseInt
				const indexIsNumber = cmd.Index.subType=='numeric' || (cmd.Index.subType=='string' && cmd.Index.currentValue !== null && cmd.Index.currentValue !== '' && !isNaN(Number(cmd.Index.currentValue)));
				if(eqLogic.customizedValues && indexIsNumber) {
					Serv.levelNum=[];	
					if(eqLogic.customizedValues.EXCELLENT && eqLogic.customizedValues.EXCELLENT != "NOT") {
						Serv.levelNum[Characteristic.AirQuality.EXCELLENT] = parseInt(eqLogic.customizedValues.EXCELLENT);
					} else {
						this.log('|warning',"Pas de config de la valeur 'Excellent', on la défini sur 50");
						Serv.levelNum[Characteristic.AirQuality.EXCELLENT]=50;
					}
					if(eqLogic.customizedValues.GOOD && eqLogic.customizedValues.GOOD != "NOT") {
						Serv.levelNum[Characteristic.AirQuality.GOOD] = parseInt(eqLogic.customizedValues.GOOD);
					} else {
						this.log('|warning',"Pas de config de la valeur 'Bon', on la défini sur 100");
						Serv.levelNum[Characteristic.AirQuality.GOOD]=100;
					}
					if(eqLogic.customizedValues.FAIR && eqLogic.customizedValues.FAIR != "NOT") {
						Serv.levelNum[Characteristic.AirQuality.FAIR] = parseInt(eqLogic.customizedValues.FAIR);
					} else {
						this.log('|warning',"Pas de config de la valeur 'Moyen', on la défini sur 150");
						Serv.levelNum[Characteristic.AirQuality.FAIR]=150;
					}
					if(eqLogic.customizedValues.INFERIOR && eqLogic.customizedValues.INFERIOR != "NOT") {
						Serv.levelNum[Characteristic.AirQuality.INFERIOR] = parseInt(eqLogic.customizedValues.INFERIOR);
					} else {
						this.log('|warning',"Pas de config de la valeur 'Inférieur', on la défini sur 200");
						Serv.levelNum[Characteristic.AirQuality.INFERIOR]=200;
					}
					if(eqLogic.customizedValues.POOR && eqLogic.customizedValues.POOR != "NOT") {
						Serv.levelNum[Characteristic.AirQuality.POOR] = parseInt(eqLogic.customizedValues.POOR);
					} else {
						this.log('|warning',"Pas de config de la valeur 'Faible', on la défini sur 1000");
						Serv.levelNum[Characteristic.AirQuality.POOR]=1000;
					}
				} else if(this.myPlugin == "homebridge") {
					if(!eqLogic.customizedValues) {
						this.log('|warning',"Pas de seuils configurés pour la qualité d'air (Indice Personnalisable) : renseignez-les sous les commandes de l'équipement dans la configuration de la pièce");
					} else {
						this.log('|warning',"La commande de qualité d'air \""+cmd.Index.name+"\" n'est pas un nombre (info/"+cmd.Index.subType+", valeur actuelle : "+cmd.Index.currentValue+") : les seuils sont ignorés");
					}
				}

				
				Serv.cmd_id = cmd.Index.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = 'AirQualityCustom';
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				
				if(this.fakegato && !eqLogic.hasLogging) {
					HBservice.characteristics.push(Characteristic.VOCDensity);
					Serv.addCharacteristic(Characteristic.VOCDensity);
					const unite = Serv.infos.Index.unite ? Serv.infos.Index.unite : '';
					if(unite) {
						const props = {};
						props.unit=unite;
						if(Serv.levelNum) {props.maxValue=parseInt(Serv.levelNum[Characteristic.AirQuality.POOR]*4.57);}
						Serv.getCharacteristic(Characteristic.VOCDensity).setProps(props);
					}
					HBservice.characteristics.push(Characteristic.AQExtraCharacteristic);
					Serv.addCharacteristic(Characteristic.AQExtraCharacteristic);

					eqLogic.loggingService ={type:"room2", options:{storage:'fs',path:this.pathHomebridgeConf},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};
					eqLogic.hasLogging=true;
				}
				
				if(this.useMatter) {matterAccessories.push(this.matter.buildAirQualityAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
				HBservice = null;
			});
		}	
		if (eqLogic.services.AirQuality) {
			eqLogic.services.AirQuality.forEach((cmd) => {
				if (!cmd.Index) {return;}
				HBservice = {
					controlService : new Service.AirQualitySensor(eqLogic.name),
					characteristics : [Characteristic.AirQuality],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.Index=cmd.Index;
				eqServicesCopy.AirQuality.forEach((cmd2) => {
					if (cmd2.PM25) {
						Serv.infos.PM25= cmd2.PM25;
					}
				});	
				// if there is a PM2.5 density, display it
				if(Serv.infos.PM25) {
					HBservice.characteristics.push(Characteristic.PM2_5Density);
					Serv.addCharacteristic(Characteristic.PM2_5Density);
				}
				// AQI Generic
				HBservice.characteristics.push(Characteristic.AQI);
				Serv.addCharacteristic(Characteristic.AQI);
				Serv.getCharacteristic(Characteristic.AQI).displayName = cmd.Index.name;
				
				if(cmd.Index.subType=='numeric') {
					Serv.levelNum=[];		
					Serv.levelNum[Characteristic.AirQuality.EXCELLENT]=50;
					Serv.levelNum[Characteristic.AirQuality.GOOD]=100;
					Serv.levelNum[Characteristic.AirQuality.FAIR]=150;
					Serv.levelNum[Characteristic.AirQuality.INFERIOR]=200;
					Serv.levelNum[Characteristic.AirQuality.POOR]=1000;
				} else {
					Serv.levelTxt=[];		
					Serv.levelTxt[Characteristic.AirQuality.EXCELLENT]="Excellent";
					Serv.levelTxt[Characteristic.AirQuality.GOOD]="Bon";
					Serv.levelTxt[Characteristic.AirQuality.FAIR]="Moyen";
					Serv.levelTxt[Characteristic.AirQuality.INFERIOR]="Inférieur";
					Serv.levelTxt[Characteristic.AirQuality.POOR]="Faible";
				}
				Serv.cmd_id = cmd.Index.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = 'AQI';
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {matterAccessories.push(this.matter.buildAirQualityAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
				HBservice = null;
			});
			// PM2.5 sans indice AQI sur l'équipement : la qualité d'air est déduite du PM2.5,
			// seuils fixes de l'indice européen EAQI (révision 2024) : bon <= 5, correct <= 15, moyen <= 50, mauvais <= 90, au-delà très / extrêmement mauvais
			if (!eqLogic.services.AirQuality.some((cmd) => cmd.Index)) {
				eqLogic.services.AirQuality.forEach((cmd) => {
					if (!cmd.PM25) {return;}
					HBservice = {
						controlService : new Service.AirQualitySensor(eqLogic.name),
						characteristics : [Characteristic.AirQuality, Characteristic.PM2_5Density],
					};
					const Serv = HBservice.controlService;
					Serv.eqLogic=eqLogic;
					Serv.actions={};
					Serv.infos={};
					Serv.infos.PM25=cmd.PM25;
					Serv.addCharacteristic(Characteristic.PM2_5Density);
					Serv.levelNum=[];
					Serv.levelNum[Characteristic.AirQuality.EXCELLENT]=5;
					Serv.levelNum[Characteristic.AirQuality.GOOD]=15;
					Serv.levelNum[Characteristic.AirQuality.FAIR]=50;
					Serv.levelNum[Characteristic.AirQuality.INFERIOR]=90;
					Serv.levelNum[Characteristic.AirQuality.POOR]=Infinity;
					Serv.cmd_id = cmd.PM25.id;
					Serv.eqID = eqLogic.id;
					Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-PM25';
					if(this.useMatter) {matterAccessories.push(this.matter.buildAirQualityAccessory(eqLogic, Serv, eqLogic.name));}
					HBservices.push(HBservice);
					HBservice = null;
				});
			}
		} 	
		if (eqLogic.services.presence) {
			eqLogic.services.presence.forEach((cmd) => {
				if (!cmd.presence) {return;}
				let SensorName=eqLogic.name;
				if(eqLogic.numDetector>1) {
					this.log('|debug',"Detecteurs multiples dans même équipement, il y en a "+eqLogic.numDetector);
					SensorName=cmd.presence.name;
				}
				HBservice = {
					controlService : new Service.MotionSensor(SensorName),
					characteristics : [Characteristic.MotionDetected],
				};
				const Serv = HBservice.controlService;
				if(eqLogic.numDetector>1) {
					this.log('|debug',"Nom du détecteur (multi) : "+SensorName);
					Serv.getCharacteristic(Characteristic.MotionDetected).displayName = SensorName;
					
					Serv.ConfiguredName=SensorName;
					HBservice.characteristics.push(Characteristic.ConfiguredName);
					Serv.addCharacteristic(Characteristic.ConfiguredName);
					Serv.getCharacteristic(Characteristic.ConfiguredName).setValue(SensorName);
				}
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.presence=cmd.presence;
				Serv.invertBinary=0;
				if(cmd.presence.display && cmd.presence.display.invertBinary != undefined) {
					Serv.invertBinary=cmd.presence.display.invertBinary;
				}
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);

				Serv.cmd_id = cmd.presence.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				
				if(this.fakegato && !HBservices.some((service) => service.characteristics.includes(Characteristic.Sensitivity))) { // for the first motion sensor of the equipment
					HBservice.characteristics.push(Characteristic.Sensitivity,Characteristic.Duration,Characteristic.LastActivation);
					Serv.addOptionalCharacteristic(Characteristic.Sensitivity);
					Serv.addOptionalCharacteristic(Characteristic.Duration);
					Serv.addOptionalCharacteristic(Characteristic.LastActivation);
				}
				if(this.fakegato && !eqLogic.hasLogging) {
					// eqLogic.loggingService = {type:"motion", options:{storage:'googleDrive',folder:'fakegato',keyPath:'/home/pi/.homebridge/'},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};
					eqLogic.loggingService = {type:"motion", options:{storage:'fs',path:this.pathHomebridgeConf},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};

					eqLogic.hasLogging=true;
				}

				if(this.useMatter) {matterAccessories.push(this.matter.buildMotionAccessory(eqLogic, Serv, SensorName));}
				HBservices.push(HBservice);
				HBservice = null;
			});
		}
		if (eqLogic.services.occupancy) {
			eqLogic.services.occupancy.forEach((cmd) => {
				if (!cmd.occupancy) {return;}
				let SensorName=eqLogic.name;
				if(eqLogic.numDetector>1) {
					this.log('|debug',"Detecteurs occupancy multiples dans même équipement, il y en a "+eqLogic.numDetector);
					SensorName=cmd.occupancy.name;
				}
				HBservice = {
					controlService : new Service.OccupancySensor(SensorName),
					characteristics : [Characteristic.OccupancyDetected],
				};
				const Serv = HBservice.controlService;
				if(eqLogic.numDetector>1) {
					this.log('|debug',"Nom du détecteur (multi) : "+SensorName);
					Serv.getCharacteristic(Characteristic.OccupancyDetected).displayName = SensorName;
					
					Serv.ConfiguredName=SensorName;
					HBservice.characteristics.push(Characteristic.ConfiguredName);
					Serv.addCharacteristic(Characteristic.ConfiguredName);
					Serv.getCharacteristic(Characteristic.ConfiguredName).setValue(SensorName);
				}
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.occupancy=cmd.occupancy;
				Serv.invertBinary=0;
				if(cmd.occupancy.display && cmd.occupancy.display.invertBinary != undefined) {
					Serv.invertBinary=cmd.occupancy.display.invertBinary;
				}
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);

				Serv.cmd_id = cmd.occupancy.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {matterAccessories.push(this.matter.buildOccupancyAccessory(eqLogic, Serv, SensorName));}
				HBservices.push(HBservice);
				HBservice = null;
			});
		}
		if (eqLogic.services.generic) {
			eqLogic.services.generic.forEach((cmd) => {
				if (!cmd.state) {return;}
				HBservice = {
					controlService : new Service.CustomService(cmd.state.name),
					characteristics : [],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.state=cmd.state;
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				var props = {};
				if(cmd.state.subType=="numeric") {
					this.log('|debug','Le générique',cmd.state.name,'est un numérique');
					// test if default value is Float or Int ?
					var CharactToSet=Characteristic.GenericFLOAT;
					var NumericGenericType='float';
					if(cmd.state.currentValue.toString().indexOf('.') == -1) {
						CharactToSet=Characteristic.GenericINT;
						NumericGenericType='int';
					}
					this.log('|debug','Sur base de sa valeur actuelle',cmd.state.currentValue,', on determine un type :',NumericGenericType);
					HBservice.characteristics.push(CharactToSet);
					Serv.addCharacteristic(CharactToSet);
					Serv.getCharacteristic(CharactToSet).displayName = cmd.state.name;
					
					const unite = cmd.state.unite ? cmd.state.unite : '';
					if(unite) {props.unit=unite;}
					if(cmd.state.configuration) {
						if(NumericGenericType=='float'){
							if(cmd.state.configuration.maxValue != null && cmd.state.configuration.maxValue != undefined && cmd.state.configuration.maxValue != "") {props.maxValue = parseFloat(cmd.state.configuration.maxValue);}
							if(cmd.state.configuration.minValue != null && cmd.state.configuration.minValue != undefined && cmd.state.configuration.minValue != "") {props.minValue = parseFloat(cmd.state.configuration.minValue);}
						} else if (NumericGenericType=='int'){
							if(cmd.state.configuration.maxValue != null && cmd.state.configuration.maxValue != undefined && cmd.state.configuration.maxValue != "") {props.maxValue = parseInt(cmd.state.configuration.maxValue);}
							if(cmd.state.configuration.minValue != null && cmd.state.configuration.minValue != undefined && cmd.state.configuration.minValue != "") {props.minValue = parseInt(cmd.state.configuration.minValue);}
						}
					}
					if(Object.keys(props).length !== 0) {
						this.log('|debug','On lui set les props suivants :',props);
						Serv.getCharacteristic(CharactToSet).setProps(props);
					}
				} else if (cmd.state.subType=="binary") {
					this.log('|debug','Le générique',cmd.state.name,'est un booléen');
					HBservice.characteristics.push(Characteristic.GenericBOOL);
					Serv.addCharacteristic(Characteristic.GenericBOOL);
					Serv.getCharacteristic(Characteristic.GenericBOOL).displayName = cmd.state.name;
				} else if (cmd.state.subType=="string" || cmd.state.subType=="other") {
					this.log('|debug','Le générique',cmd.state.name,'est une chaîne');
					HBservice.characteristics.push(Characteristic.GenericSTRING);
					Serv.addCharacteristic(Characteristic.GenericSTRING);
					Serv.getCharacteristic(Characteristic.GenericSTRING).displayName = cmd.state.name;
					
					const unite = cmd.state.unite ? cmd.state.unite : '';
					if(unite) {props.unit=unite;}
					if(Object.keys(props).length !== 0) {
						this.log('|debug','On lui set les props suivants :',props);
						Serv.getCharacteristic(Characteristic.GenericSTRING).setProps(props);
					}
				}					
				Serv.cmd_id = cmd.state.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id +'-' + Serv.subtype;
				HBservices.push(HBservice);
				HBservice = null;
			});
		}
		if (eqLogic.services.uv) {
			eqLogic.services.uv.forEach((cmd) => {
				if (!cmd.uv) {return;}
				HBservice = {
					controlService : new Service.WeatherService(eqLogic.name),
					characteristics : [Characteristic.UVIndex],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.uv=cmd.uv;
				Serv.cmd_id = cmd.uv.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				HBservices.push(HBservice);
				HBservice = null;
			});
		}		
		if (eqLogic.services.speaker) {
			eqLogic.services.speaker.forEach((cmd) => {
				if (!cmd.volume) {return;}
				HBservice = {
					controlService : new Service.Speaker(eqLogic.name),
					characteristics : [Characteristic.Mute,Characteristic.Volume],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.volume=cmd.volume;
				eqServicesCopy.speaker.forEach((cmd2) => {
					if (cmd2.mute_toggle) {
						Serv.actions.mute_toggle = cmd2.mute_toggle;
					} else if (cmd2.mute_on) {
						Serv.actions.mute_on = cmd2.mute_on;
					} else if (cmd2.mute_off) {
						Serv.actions.mute_off = cmd2.mute_off;
					} else if (cmd2.set_volume) {
						Serv.actions.set_volume = cmd2.set_volume;
					} else if (cmd2.mute) {
						Serv.infos.mute=cmd2.mute;
					}
				});
				if(!Serv.actions.set_volume) {this.log('|warning','Pas de type générique "Action/Haut-Parleur Volume"');}
				if(!Serv.actions.mute_toggle && !Serv.actions.mute_on && Serv.actions.mute_off) {this.log('|warning','Pas de type générique "Action/Haut-Parleur Mute"');}
				if(!Serv.actions.mute_toggle && Serv.actions.mute_on && !Serv.actions.mute_off) {this.log('|warning','Pas de type générique "Action/Haut-Parleur UnMute"');}
				if(!Serv.actions.mute_toggle && !Serv.actions.mute_on && !Serv.actions.mute_off) {this.log('|warning','Pas de type générique "Action/Haut-Parleur Toggle Mute" / "Action/Haut-Parleur Mute" / "Action/Haut-Parleur UnMute"');}
				Serv.cmd_id = cmd.volume.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {matterAccessories.push(this.matter.buildSpeakerAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
			});
			if(!HBservice) {
				this.log('|warning','Pas de type générique "Info/Haut-Parleur Volume"');
			} else {
				HBservice = null;
			}
		}			
		if (eqLogic.services.temperature) {
			eqLogic.services.temperature.forEach((cmd) => {
				if (!cmd.temperature) {return;}
				HBservice = {
					controlService : new Service.TemperatureSensor(eqLogic.name),
					characteristics : [Characteristic.CurrentTemperature],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.temperature=cmd.temperature;
				
				HBservice.characteristics.push(Characteristic.TemperatureDisplayUnits);
				Serv.addOptionalCharacteristic(Characteristic.TemperatureDisplayUnits);
				Serv.getCharacteristic(Characteristic.TemperatureDisplayUnits).updateValue(Characteristic.TemperatureDisplayUnits.CELSIUS);
				
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				Serv.cmd_id = cmd.temperature.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.fakegato && !eqLogic.hasLogging) {
					eqLogic.loggingService ={type:"weather", options:{storage:'fs',path:this.pathHomebridgeConf},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};
					eqLogic.hasLogging=true;
				}

				if(this.useMatter) {matterAccessories.push(this.matter.buildTemperatureAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
				HBservice = null;
			});

		}
		if (eqLogic.services.humidity) {
			eqLogic.services.humidity.forEach((cmd) => {
				if (!cmd.humidity) {return;}
				HBservice = {
					controlService : new Service.HumiditySensor(eqLogic.name),
					characteristics : [Characteristic.CurrentRelativeHumidity],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.humidity=cmd.humidity;
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				Serv.cmd_id = cmd.humidity.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				
				if(this.fakegato && !eqLogic.hasLogging) {
					eqLogic.loggingService = {type:"weather", options:{storage:'fs',path:this.pathHomebridgeConf},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};
					eqLogic.hasLogging=true;
				}

				if(this.useMatter) {matterAccessories.push(this.matter.buildHumidityAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
				HBservice = null;
			});
		}
		if (eqLogic.services.pressure) {
			eqLogic.services.pressure.forEach((cmd) => {
				if (!cmd.pressure) {return;}
				HBservice = {
					controlService : new Service.PressureSensor(eqLogic.name),
					characteristics : [Characteristic.AirPressure],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.pressure=cmd.pressure;
				Serv.cmd_id = cmd.pressure.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				
				if(this.fakegato && !eqLogic.hasLogging) {
					eqLogic.loggingService = {type:"weather", options:{storage:'fs',path:this.pathHomebridgeConf},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};
					eqLogic.hasLogging=true;
				}
				
				HBservices.push(HBservice);
				HBservice = null;
			});
		}			
		if (eqLogic.services.smoke) {
			eqLogic.services.smoke.forEach((cmd) => {
				if (!cmd.smoke) {return;}
				HBservice = {
					controlService : new Service.SmokeSensor(eqLogic.name),
					characteristics : [Characteristic.SmokeDetected],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.smoke=cmd.smoke;
				Serv.invertBinary=0;
				if(cmd.smoke.display && cmd.smoke.display.invertBinary != undefined) {
					Serv.invertBinary=cmd.smoke.display.invertBinary;
				}
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				Serv.cmd_id = cmd.smoke.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;

				if(this.useMatter) {matterAccessories.push(this.matter.buildSmokeAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
				HBservice = null;
			});
		}
		if (eqLogic.services.flood) {
			eqLogic.services.flood.forEach((cmd) => {
				if (!cmd.flood) {return;}
				HBservice = {
					controlService : new Service.LeakSensor(eqLogic.name),
					characteristics : [Characteristic.LeakDetected],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.flood=cmd.flood;
				Serv.invertBinary=0;
				if(cmd.flood.display && cmd.flood.display.invertBinary != undefined) {
					Serv.invertBinary=cmd.flood.display.invertBinary;
				}
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				Serv.cmd_id = cmd.flood.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;

				if(this.useMatter) {matterAccessories.push(this.matter.buildLeakAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
				HBservice = null;
			});
		}
		if (eqLogic.services.opening) {
			eqLogic.services.opening.forEach((cmd) => {
				if (!cmd.opening) {return;}
				HBservice = {
					controlService : new Service.ContactSensor(eqLogic.name),
					characteristics : [Characteristic.ContactSensorState],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.opening=cmd.opening;
				Serv.invertBinary=0;
				if(cmd.opening.display && cmd.opening.display.invertBinary != undefined) {
					Serv.invertBinary=cmd.opening.display.invertBinary;
				}
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				Serv.cmd_id = cmd.opening.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				
				if(this.fakegato && !HBservices.some((service) => service.characteristics.includes(Characteristic.TimesOpened))) { // counted for the first contact of the equipment
					HBservice.characteristics.push(Characteristic.TimesOpened,Characteristic.Char118,Characteristic.Char119,Characteristic.ResetTotal,Characteristic.LastActivation);
					Serv.addOptionalCharacteristic(Characteristic.TimesOpened);
					Serv.addOptionalCharacteristic(Characteristic.Char118);
					Serv.addOptionalCharacteristic(Characteristic.Char119);
					Serv.addOptionalCharacteristic(Characteristic.ResetTotal);
					Serv.addOptionalCharacteristic(Characteristic.LastActivation);
				}
				if(this.fakegato && !eqLogic.hasLogging) {
					eqLogic.loggingService = {type:"door", options:{storage:'fs',path:this.pathHomebridgeConf},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};
					eqLogic.hasLogging=true;
				}

				if(this.useMatter) {matterAccessories.push(this.matter.buildContactAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
				HBservice = null;
			});
		}
		if (eqLogic.services.brightness) {
			eqLogic.services.brightness.forEach((cmd) => {
				if (!cmd.brightness) {return;}
				HBservice = {
					controlService : new Service.LightSensor(eqLogic.name),
					characteristics : [Characteristic.CurrentAmbientLightLevel],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.brightness=cmd.brightness;
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				Serv.cmd_id = cmd.brightness.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.fakegato && !eqLogic.hasLogging) {
					// HBservice.characteristics.push(Characteristic.Sensitivity,Characteristic.Duration,Characteristic.LastActivation);

					// eqLogic.loggingService = {type:"motion", options:{storage:'googleDrive',folder:'fakegato',keyPath:'/home/pi/.homebridge/'},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};
					eqLogic.loggingService = {type:"custom", options:{storage:'fs',path:this.pathHomebridgeConf},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};

					eqLogic.hasLogging=true;
				}
				if(this.useMatter) {matterAccessories.push(this.matter.buildBrightnessAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
				HBservice = null;
			});
		}
		if (eqLogic.services.GarageDoor) {
			eqLogic.services.GarageDoor.forEach((cmd) => {
				if (!cmd.state) {return;}
				HBservice = {
					controlService : new Service.GarageDoorOpener(eqLogic.name),
					characteristics : [Characteristic.CurrentDoorState, Characteristic.TargetDoorState],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.state=cmd.state;
				eqServicesCopy.GarageDoor.forEach((cmd2) => {
					if (cmd2.on) {
						Serv.actions.on = cmd2.on;
					} else if (cmd2.off) {
						Serv.actions.off = cmd2.off;
					} else if (cmd2.toggle) {
						Serv.actions.toggle = cmd2.toggle;
					}
				});
				if(!Serv.actions.toggle && !Serv.actions.on && Serv.actions.off) {this.log('|warning','Pas de type générique "Action/Portail ou garage bouton d\'ouverture"');}
				if(!Serv.actions.toggle && Serv.actions.on && !Serv.actions.off) {this.log('|warning','Pas de type générique "Action/Portail ou garage bouton de fermeture"');}
				if(!Serv.actions.toggle && !Serv.actions.on && !Serv.actions.off) {this.log('|warning','Pas de type générique ""Action/Portail ou garage bouton toggle" / "Action/Portail ou garage bouton d\'ouverture" / "Action/Portail ou garage bouton de fermeture"');}
								
				if(eqLogic.customizedValues) {
					Serv.customizedValues = eqLogic.customizedValues;
				}
				
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				Serv.cmd_id = cmd.state.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {matterAccessories.push(this.matter.buildClosureAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
			});
			if(!HBservice) {
				this.log('|warning','Pas de type générique "Info/Garage état ouvrant" ou "Info/Portail état ouvrant"');
			} else {
				HBservice = null;
			}
		}
		if (eqLogic.services.lock) {
			eqLogic.services.lock.forEach((cmd) => {
				if (!cmd.state) {return;}
				HBservice = {
					controlService : new Service.LockMechanism(eqLogic.name),
					characteristics : [Characteristic.LockCurrentState, Characteristic.LockTargetState],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.state=cmd.state;
				eqServicesCopy.lock.forEach((cmd2) => {
					if (cmd2.on) {
						Serv.actions.on = cmd2.on;
					} else if (cmd2.off) {
						Serv.actions.off = cmd2.off;
					}
				});
				if(!Serv.actions.on) {this.log('|warning','Pas de type générique "Action/Serrure Bouton Ouvrir"');}
				// if(!Serv.actions.off) {this.log('|warning','Pas de type générique "Action/Serrure Bouton Fermer"');}
				
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				Serv.cmd_id = cmd.state.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {matterAccessories.push(this.matter.buildLockAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
			});
			if(!HBservice) {
				this.log('|warning','Pas de type générique "Info/Serrure Etat"');
			} else {
				HBservice = null;
			}
		}
		if (eqLogic.services.StatelessSwitch) {
			eqLogic.services.StatelessSwitch.forEach((cmd) => {
				if (!cmd.eventType) {return;}
				let buttonSingle,buttonDouble,buttonLong;
				
				if(!cmd.eventType.customizedValues) { // never saved in the plugin : same values as the ones its window shows by default
					cmd.eventType.customizedValues = {'SINGLE':'0','DOUBLE':'1','LONG':'2'};
					this.log('|info','Valeurs du bouton pas encore enregistrées, utilisation des valeurs par défaut : 0 = simple, 1 = double, 2 = long');
				}
				if(cmd.eventType.customizedValues.SINGLE) {
					buttonSingle = cmd.eventType.customizedValues.SINGLE.split(';');
				} else {
					buttonSingle = [""];
				}
				if(cmd.eventType.customizedValues.DOUBLE) {
					buttonDouble = cmd.eventType.customizedValues.DOUBLE.split(';');
				} else {
					buttonDouble = [""];
				}
				if(cmd.eventType.customizedValues.LONG) {
					buttonLong = cmd.eventType.customizedValues.LONG.split(';');
				} else {
					buttonLong = [""];
				}
				const maxValues = Math.max(buttonSingle.length,buttonDouble.length,buttonLong.length);
				
				if(buttonSingle.length === buttonDouble.length && buttonDouble.length === buttonLong.length) {
				
					for(let b = 0;b<maxValues;b++) {
						const numButton = b+1;
						if(buttonSingle[b].trim() == '' && buttonDouble[b].trim() == '' && buttonLong[b].trim() == '') { // HomeKit refuses a button without any event
							this.log('|warning','Aucune valeur pour le bouton '+numButton+' : il est ignoré');
							continue;
						}
						HBservice = {
							controlService : new Service.StatelessProgrammableSwitch(eqLogic.name+' '+numButton),
							characteristics : [Characteristic.ProgrammableSwitchEvent, Characteristic.ServiceLabelIndex],
						};
						const Serv = HBservice.controlService;
						Serv.eqLogic=eqLogic;
						eqLogic.indexStateless = ++eqLogic.indexStateless || 1;
						Serv.ServiceLabelIndex = numButton;
						Serv.type='Multi';
						
						Serv.customizedValues = cmd.eventType.customizedValues;
						const values = [];
						if(buttonSingle[b].trim() != '') {values.push(Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS);}
						if(buttonDouble[b].trim() != '') {values.push(Characteristic.ProgrammableSwitchEvent.DOUBLE_PRESS);}
						if(buttonLong[b].trim() != '') {values.push(Characteristic.ProgrammableSwitchEvent.LONG_PRESS);}
						this.log('|debug','ValidValues',values);
						Serv.getCharacteristic(Characteristic.ProgrammableSwitchEvent).setProps({validValues:values});
						
						Serv.getCharacteristic(Characteristic.ServiceLabelIndex).updateValue(Serv.ServiceLabelIndex);
						Serv.actions={};
						Serv.infos={};
						Serv.infos.eventType=cmd.eventType;
						Serv.cmd_id = cmd.eventType.id;
						Serv.eqID = eqLogic.id;
						Serv.subtype = Serv.subtype || '';
						Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype+numButton;
						
						if(!eqLogic.LabelExists) {
							const tmpHBservice = {
								controlService : new Service.ServiceLabel(eqLogic.name, eqLogic.id+'_label'),
								characteristics : [Characteristic.ServiceLabelNamespace],
							};
							const Namespace = Characteristic.ServiceLabelNamespace.ARABIC_NUMERALS;
							// let Namespace = Characteristic.ServiceLabelNamespace.DOTS;
							tmpHBservice.controlService.getCharacteristic(Characteristic.ServiceLabelNamespace).updateValue(Namespace);
							tmpHBservice.controlService.cmd_id = eqLogic.id+'_label';
							eqLogic.LabelExists = tmpHBservice.controlService;
							HBservices.push(tmpHBservice);
						}
						
						if(this.useMatter && values.length) {matterButtons.push({Serv, name: eqLogic.name+' '+numButton, double: values.includes(Characteristic.ProgrammableSwitchEvent.DOUBLE_PRESS), long: values.includes(Characteristic.ProgrammableSwitchEvent.LONG_PRESS)});}
						HBservices.push(HBservice);
						HBservice = null;
					}
					
				} else {
					this.log('|warning',"Pas le même nombre de boutons pour chaque évènement (il doit y avoir le même nombre de ';')");
				}
			});
		}		
		if (eqLogic.services.StatelessSwitchMono) {
			const buttonList=[];
			eqLogic.services.StatelessSwitchMono.forEach((cmd) => {
				if(cmd.Single || cmd.Double || cmd.Long) {
					let Label = "";
					if(cmd.Single) {Label = "Simple";}
					if(cmd.Double) {Label = "Double";}
					if(cmd.Long) {Label = "Long";}
					
					const cmdType = cmd.Single || cmd.Double || cmd.Long;
					if(buttonList[cmdType.customizedValues.BUTTON] === undefined) {buttonList[cmdType.customizedValues.BUTTON] = [];}
					buttonList[cmdType.customizedValues.BUTTON][Label] = cmdType;
				}		
			});	

			if(buttonList.length) {
				for(const b in buttonList) {
					if (buttonList.hasOwnProperty(b)) {
						const cmdType = buttonList[b];
						if(parseInt(b) === 0) { // one button by event
							for(const e in cmdType) {
								if (cmdType.hasOwnProperty(e)) {
									HBservice = {
										controlService : new Service.StatelessProgrammableSwitch(eqLogic.name+' '+cmdType[e].name+' '+e+' Click'),
										characteristics : [Characteristic.ProgrammableSwitchEvent, Characteristic.ServiceLabelIndex],
									};
									const Serv = HBservice.controlService;
									Serv.eqLogic=eqLogic;
									eqLogic.indexStateless = ++eqLogic.indexStateless || 1;
									Serv.ServiceLabelIndex = 20+eqLogic.indexStateless;
									Serv.type = 'Mono';
									Serv.actions={};
									Serv.infos={};
									Serv.cmd_id ='';
									
									const values = [];
									switch(e) {
										case 'Simple':
											values.push(Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS);
											Serv.infos.Single=cmdType[e];
											Serv.cmd_id += Serv.infos.Single.id;
										break;
										case 'Double':
											values.push(Characteristic.ProgrammableSwitchEvent.DOUBLE_PRESS);
											Serv.infos.Double=cmdType[e];
											Serv.cmd_id += Serv.infos.Double.id;
										break;
										case 'Long':
											values.push(Characteristic.ProgrammableSwitchEvent.LONG_PRESS);
											Serv.infos.Long=cmdType[e];
											Serv.cmd_id += Serv.infos.Long.id;
										break;
									}
									this.log('|debug','ValidValues 0 Mono',values);
									Serv.getCharacteristic(Characteristic.ProgrammableSwitchEvent).setProps({validValues:values});

									
									Serv.getCharacteristic(Characteristic.ServiceLabelIndex).updateValue(Serv.ServiceLabelIndex);

									Serv.eqID = eqLogic.id;
									Serv.subtype = Serv.subtype || '';
									Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
									
									if(!eqLogic.LabelService) {
										const tmpHBservice = {
											controlService : new Service.ServiceLabel(eqLogic.name, eqLogic.id+'_label'),
											characteristics : [Characteristic.ServiceLabelNamespace],
										};
										const Namespace = Characteristic.ServiceLabelNamespace.ARABIC_NUMERALS;
										// let Namespace = Characteristic.ServiceLabelNamespace.DOTS;
										tmpHBservice.controlService.getCharacteristic(Characteristic.ServiceLabelNamespace).updateValue(Namespace);
										tmpHBservice.controlService.cmd_id = eqLogic.id+'_label';
										eqLogic.LabelService = tmpHBservice.controlService;
										HBservices.push(tmpHBservice);
									}
									
									if(this.useMatter) {matterButtons.push({Serv, name: eqLogic.name+' '+cmdType[e].name+' '+e, double: e == 'Double', long: e == 'Long'});}
									HBservices.push(HBservice);
									HBservice = null;
								}
							}
						} else { // groupped buttons
							HBservice = {
								controlService : new Service.StatelessProgrammableSwitch(eqLogic.name+' '+b),
								characteristics : [Characteristic.ProgrammableSwitchEvent, Characteristic.ServiceLabelIndex],
							};
							const Serv = HBservice.controlService;
							Serv.eqLogic=eqLogic;
							Serv.ServiceLabelIndex = b;
							Serv.type = 'Mono';
							Serv.actions={};
							Serv.infos={};
							Serv.cmd_id ='';
							
							const values = [];
							if(cmdType.Simple !== undefined) {
								values.push(Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS);
								Serv.infos.Single=cmdType.Simple;
								Serv.cmd_id += Serv.infos.Single.id;
							}
							if(cmdType.Double !== undefined) {
								values.push(Characteristic.ProgrammableSwitchEvent.DOUBLE_PRESS);
								Serv.infos.Double=cmdType.Double;
								Serv.cmd_id += Serv.infos.Double.id;
							}
							if(cmdType.Long !== undefined) {
								values.push(Characteristic.ProgrammableSwitchEvent.LONG_PRESS);
								Serv.infos.Long=cmdType.Long;
								Serv.cmd_id += Serv.infos.Long.id;
							}
							this.log('|debug','ValidValues '+b+' Mono',values);
							Serv.getCharacteristic(Characteristic.ProgrammableSwitchEvent).setProps({validValues:values});

							
							Serv.getCharacteristic(Characteristic.ServiceLabelIndex).updateValue(Serv.ServiceLabelIndex);

							Serv.eqID = eqLogic.id;
							Serv.subtype = Serv.subtype || '';
							Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
							
							if(!eqLogic.LabelService) {
								const tmpHBservice = {
									controlService : new Service.ServiceLabel(eqLogic.name, eqLogic.id+'_label'),
									characteristics : [Characteristic.ServiceLabelNamespace],
								};
								const Namespace = Characteristic.ServiceLabelNamespace.ARABIC_NUMERALS;
								// let Namespace = Characteristic.ServiceLabelNamespace.DOTS;
								tmpHBservice.controlService.getCharacteristic(Characteristic.ServiceLabelNamespace).updateValue(Namespace);
								tmpHBservice.controlService.cmd_id = eqLogic.id+'_label';
								eqLogic.LabelService = tmpHBservice.controlService;
								HBservices.push(tmpHBservice);
							}
							
							if(this.useMatter) {matterButtons.push({Serv, name: eqLogic.name+' '+b, double: cmdType.Double !== undefined, long: cmdType.Long !== undefined});}
							HBservices.push(HBservice);
							HBservice = null;
							
							
							
						}
					}
				}
			}	
			
		}	
		if (matterButtons.length) {
			matterAccessories.push(this.matter.buildButtonsAccessory(eqLogic, {subtype: eqLogic.id+'-buttons', buttons: matterButtons}, eqLogic.name));
		}
		if (eqLogic.services.weather) {
			eqLogic.services.weather.forEach((cmd) => {
				if(cmd.temperature) {
					HBservice = {
						controlService : new Service.TemperatureSensor(eqLogic.name),
						characteristics : [Characteristic.CurrentTemperature],
					};
					const Serv = HBservice.controlService;
					Serv.eqLogic=eqLogic;
					Serv.actions={};
					Serv.infos={};
					Serv.infos.temperature=cmd.temperature;
					Serv.isPrimaryService = true;

					HBservice.characteristics.push(Characteristic.TemperatureDisplayUnits);
					Serv.addOptionalCharacteristic(Characteristic.TemperatureDisplayUnits);
					Serv.getCharacteristic(Characteristic.TemperatureDisplayUnits).updateValue(Characteristic.TemperatureDisplayUnits.CELSIUS);

					// add Active, Tampered and Defect Characteristics if needed
					HBservice=this.createStatusCharact(HBservice,eqServicesCopy);	

					Serv.cmd_id = cmd.temperature.id;
					Serv.eqID = eqLogic.id;
					Serv.subtype = Serv.cmd_id;
					Serv.subtype = Serv.subtype || '';
					Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
					
					if(this.fakegato && !eqLogic.hasLogging) {
						eqLogic.loggingService ={type:"weather", options:{storage:'fs',path:this.pathHomebridgeConf},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};
						eqLogic.hasLogging=true;
					}
					
					if(this.useMatter) {matterAccessories.push(this.matter.buildTemperatureAccessory(eqLogic, Serv, eqLogic.name));}
					HBservices.push(HBservice);
					HBservice = null;
				}		
				if(cmd.humidity) {
					HBservice = {
						controlService : new Service.HumiditySensor(eqLogic.name),
						characteristics : [Characteristic.CurrentRelativeHumidity],
					};
					const Serv = HBservice.controlService;
					Serv.eqLogic=eqLogic;
					Serv.actions={};
					Serv.infos={};
					Serv.infos.humidity=cmd.humidity;

					Serv.cmd_id = cmd.humidity.id;
					Serv.eqID = eqLogic.id;
					Serv.subtype = Serv.cmd_id;
					Serv.subtype = Serv.subtype || '';
					Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
					
					if(this.fakegato && !eqLogic.hasLogging) {
						eqLogic.loggingService ={type:"weather", options:{storage:'fs',path:this.pathHomebridgeConf},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};
						eqLogic.hasLogging=true;
					}
					
					if(this.useMatter) {matterAccessories.push(this.matter.buildHumidityAccessory(eqLogic, Serv, eqLogic.name));}
					HBservices.push(HBservice);
					HBservice = null;
				}		
				if(cmd.pressure) {
					HBservice = {
						controlService : new Service.PressureSensor(eqLogic.name),
						characteristics : [Characteristic.AirPressure],
					};
					const Serv = HBservice.controlService;
					Serv.eqLogic=eqLogic;
					Serv.actions={};
					Serv.infos={};
					Serv.infos.pressure=cmd.pressure;

					Serv.cmd_id = cmd.pressure.id;
					Serv.eqID = eqLogic.id;
					Serv.subtype = Serv.cmd_id;
					Serv.subtype = Serv.subtype || '';
					Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
					
					if(this.fakegato && !eqLogic.hasLogging) {
						eqLogic.loggingService ={type:"weather", options:{storage:'fs',path:this.pathHomebridgeConf},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};
						eqLogic.hasLogging=true;
					}
					
					HBservices.push(HBservice);
					HBservice = null;
				}				
				if(cmd.condition) {
					HBservice = {
						controlService : new Service.WeatherService(eqLogic.name),
						characteristics : [Characteristic.WeatherCondition],
					};
					const Serv = HBservice.controlService;
					Serv.eqLogic=eqLogic;
					Serv.actions={};
					Serv.infos={};
					Serv.infos.condition=cmd.condition;

					eqServicesCopy.weather.forEach((cmd2) => {
						if (cmd2.wind_speed) {
							Serv.infos.wind_speed=cmd2.wind_speed;
							HBservice.characteristics.push(Characteristic.WindSpeed);
							Serv.addCharacteristic(Characteristic.WindSpeed);
							Serv.getCharacteristic(Characteristic.WindSpeed).displayName = cmd2.wind_speed.name;
							
							const unite = Serv.infos.wind_speed.unite ? Serv.infos.wind_speed.unite : '';
							if(unite) {
								const props = {};
								props.unit=unite;
								Serv.getCharacteristic(Characteristic.WindSpeed).setProps(props);
							}
						} else if (cmd2.wind_direction) {
							Serv.infos.wind_direction=cmd2.wind_direction;
							HBservice.characteristics.push(Characteristic.WindDirection);
							Serv.addCharacteristic(Characteristic.WindDirection);
							Serv.getCharacteristic(Characteristic.WindDirection).displayName = cmd2.wind_direction.name;
						} else if (cmd2.UVIndex) {
							Serv.infos.UVIndex=cmd2.UVIndex;
							HBservice.characteristics.push(Characteristic.UVIndex);
							Serv.addCharacteristic(Characteristic.UVIndex);
							Serv.getCharacteristic(Characteristic.UVIndex).displayName = cmd2.UVIndex.name;
						} else if (cmd2.visibility) {
							Serv.infos.visibility=cmd2.visibility;
							HBservice.characteristics.push(Characteristic.Visibility);
							Serv.addCharacteristic(Characteristic.Visibility);
							Serv.getCharacteristic(Characteristic.Visibility).displayName = cmd2.visibility.name;

							const unite = Serv.infos.visibility.unite ? Serv.infos.visibility.unite : '';
							if(unite) {
								const props = {};
								props.unit=unite;
								Serv.getCharacteristic(Characteristic.Visibility).setProps(props);
							}
						} else if (cmd2.rain) {
							Serv.infos.rain=cmd2.rain;
							HBservice.characteristics.push(Characteristic.Rain);
							Serv.addCharacteristic(Characteristic.Rain);
							Serv.getCharacteristic(Characteristic.Rain).displayName = cmd2.rain.name;
						} else if (cmd2.snow) {
							Serv.infos.snow=cmd2.snow;
							HBservice.characteristics.push(Characteristic.Snow);
							Serv.addCharacteristic(Characteristic.Snow);
							Serv.getCharacteristic(Characteristic.Snow).displayName = cmd2.snow.name;
						} else if (cmd2.temperature_min) {
							Serv.infos.temperature_min=cmd2.temperature_min;
							HBservice.characteristics.push(Characteristic.MinimumTemperature);
							Serv.addCharacteristic(Characteristic.MinimumTemperature);
							Serv.getCharacteristic(Characteristic.MinimumTemperature).displayName = cmd2.temperature_min.name;
						}
					});

					Serv.cmd_id = cmd.condition.id;
					Serv.eqID = eqLogic.id;
					Serv.subtype = Serv.cmd_id;
					Serv.subtype = Serv.subtype || '';
					Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
					
					HBservices.push(HBservice);
					HBservice = null;
				}
			});
		}		
		if (eqLogic.services.thermostat) {
			eqLogic.services.thermostat.forEach((cmd) => {
				if (!cmd.setpoint) {return;}
				HBservice = {
					controlService : new Service.Thermostat(eqLogic.name),
					characteristics : [Characteristic.CurrentTemperature, Characteristic.TargetTemperature, Characteristic.CurrentHeatingCoolingState, Characteristic.TargetHeatingCoolingState],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.setpoint=cmd.setpoint;
				Serv.thermo={};
				
				HBservice.characteristics.push(Characteristic.TemperatureDisplayUnits);
				Serv.addOptionalCharacteristic(Characteristic.TemperatureDisplayUnits);
				Serv.getCharacteristic(Characteristic.TemperatureDisplayUnits).updateValue(Characteristic.TemperatureDisplayUnits.CELSIUS);
				
				eqServicesCopy.thermostat.forEach((cmd2) => {
					if (cmd2.state_name) {
						Serv.infos.state_name=cmd2.state_name;
					} else if (cmd2.lock) {
						Serv.infos.lock=cmd2.lock;
						HBservice.characteristics.push(Characteristic.LockPhysicalControls);
						Serv.addCharacteristic(Characteristic.LockPhysicalControls);
						Serv.getCharacteristic(Characteristic.LockPhysicalControls).displayName = cmd2.lock.name;
					} else if (cmd2.mode) {
						Serv.infos.mode=cmd2.mode;
					} else if (cmd2.temperature) {
						Serv.infos.temperature=cmd2.temperature;
					} else if (cmd2.state) {
						Serv.infos.state=cmd2.state;
					} else if (cmd2.set_lock) {
						Serv.actions.set_lock=cmd2.set_lock;
					} else if (cmd2.set_unlock) {
						Serv.actions.set_unlock=cmd2.set_unlock;
					} else if (cmd2.set_setpoint) {
						Serv.actions.set_setpoint=cmd2.set_setpoint;
					}
				});

				var props = {};
				if(Serv.actions.set_setpoint && Serv.actions.set_setpoint.configuration && Serv.actions.set_setpoint.configuration.minValue && parseInt(Serv.actions.set_setpoint.configuration.minValue)) {
					props.minValue = parseInt(Serv.actions.set_setpoint.configuration.minValue);
				}
				if(Serv.actions.set_setpoint && Serv.actions.set_setpoint.configuration && Serv.actions.set_setpoint.configuration.maxValue && parseInt(Serv.actions.set_setpoint.configuration.maxValue)) {
					props.maxValue = parseInt(Serv.actions.set_setpoint.configuration.maxValue);
				}
				if(props.minValue && props.maxValue) {
					Serv.getCharacteristic(Characteristic.TargetTemperature).setProps(props);	
				}
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);	

				props = {};
				props.validValues=[0];
				if(eqLogic.thermoModes) {
					if(eqLogic.thermoModes.Chauf && eqLogic.thermoModes.Chauf != "NOT") {
						Serv.thermo.chauf = {};
						const splitted = eqLogic.thermoModes.Chauf.split('|');
						Serv.thermo.chauf.mode_label = splitted[1];
						Serv.thermo.chauf.mode_id = splitted[0];
						props.validValues.push(1);
					} else {
						this.log('|info','Mode Chauffage non configuré : il ne sera pas proposé dans Maison');
					}
					if(eqLogic.thermoModes.Clim && eqLogic.thermoModes.Clim != "NOT") {
						Serv.thermo.clim = {};
						const splitted = eqLogic.thermoModes.Clim.split('|');
						Serv.thermo.clim.mode_label = splitted[1];
						Serv.thermo.clim.mode_id = splitted[0];
						props.validValues.push(2);
					} else {
						this.log('|info','Mode Climatisation non configuré : il ne sera pas proposé dans Maison');
					}
					if(eqLogic.thermoModes.Off && eqLogic.thermoModes.Off != "NOT") {
						Serv.thermo.off = {};
						const splitted = eqLogic.thermoModes.Off.split('|');
						Serv.thermo.off.mode_label = splitted[1];
						Serv.thermo.off.mode_id = splitted[0];
					} else {
						this.log('|warning','Pas de config du mode Arrêt : "Éteint" dans Maison ne fera rien');
					}
					thermoAutoConfig(eqLogic.thermoModes.Auto, Serv.thermo);
				} else if(this.myPlugin == "homebridge") {
					this.log('|warning','Pas de config des modes du thermostat');
				}
				// Serv.getCharacteristic(Characteristic.CurrentHeatingCoolingState).setProps(props);
				if (!Serv.thermo.hideAuto) {props.validValues.push(Characteristic.TargetHeatingCoolingState.AUTO);}
				Serv.getCharacteristic(Characteristic.TargetHeatingCoolingState).setProps(props);
				Serv.cmd_id = cmd.setpoint.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {matterAccessories.push(this.matter.buildThermostatAccessory(eqLogic, Serv, eqLogic.name));}
				if(this.fakegato) { // share of the time spent heating. Its two Eve Thermo neighbours (ProgramData, ProgramCommand) only bring a schedule that Jeedom can't follow
					HBservice.characteristics.push(Characteristic.ValvePosition);
					Serv.addCharacteristic(Characteristic.ValvePosition);
				}
				if(this.fakegato && !eqLogic.hasLogging) {
					eqLogic.loggingService ={type:"thermo", options:{storage:'fs',path:this.pathHomebridgeConf},subtype:Serv.eqID+'-history',cmd_id:Serv.eqID};
					eqLogic.hasLogging=true;
				}
				HBservices.push(HBservice);
				HBservice = null;
			});
		}
		if (eqLogic.services.thermostatHC) {
			eqLogic.services.thermostatHC.forEach((cmd) => {
				if (!cmd.setpointH) {return;}
				HBservice = {
					controlService : new Service.HeaterCooler(eqLogic.name),
					characteristics : [Characteristic.CurrentTemperature, Characteristic.CoolingThresholdTemperature, Characteristic.HeatingThresholdTemperature, Characteristic.CurrentHeaterCoolerState, Characteristic.TargetHeaterCoolerState, Characteristic.Active],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.setpointH=cmd.setpointH;
				Serv.thermoHC={};
				
				HBservice.characteristics.push(Characteristic.TemperatureDisplayUnits);
				Serv.addOptionalCharacteristic(Characteristic.TemperatureDisplayUnits);
				Serv.getCharacteristic(Characteristic.TemperatureDisplayUnits).updateValue(Characteristic.TemperatureDisplayUnits.CELSIUS);
				
				eqServicesCopy.thermostatHC.forEach((cmd2) => {
					if (cmd2.setpointC) {
						Serv.infos.setpointC=cmd2.setpointC;
					} else if (cmd2.state_name) {
						Serv.infos.state_name=cmd2.state_name;
					} else if (cmd2.lock) {
						Serv.infos.lock=cmd2.lock;
						HBservice.characteristics.push(Characteristic.LockPhysicalControls);
						Serv.addCharacteristic(Characteristic.LockPhysicalControls);
						Serv.getCharacteristic(Characteristic.LockPhysicalControls).displayName = cmd2.lock.name;
					} else if (cmd2.mode) {
						Serv.infos.mode=cmd2.mode;
					} else if (cmd2.temperature) {
						Serv.infos.temperature=cmd2.temperature;
					} else if (cmd2.state) {
						Serv.infos.state=cmd2.state;
					} else if (cmd2.set_lock) {
						Serv.actions.set_lock=cmd2.set_lock;
					} else if (cmd2.set_unlock) {
						Serv.actions.set_unlock=cmd2.set_unlock;
					} else if (cmd2.set_setpointH) {
						Serv.actions.set_setpointH=cmd2.set_setpointH;
					} else if (cmd2.set_setpointC) {
						Serv.actions.set_setpointC=cmd2.set_setpointC;
					}
				});

				var props = {};
				if(Serv.actions.set_setpointH && Serv.actions.set_setpointH.configuration && Serv.actions.set_setpointH.configuration.minValue && parseInt(Serv.actions.set_setpointH.configuration.minValue)) {
					props.minValue = parseInt(Serv.actions.set_setpointH.configuration.minValue);
				}
				if(Serv.actions.set_setpointH && Serv.actions.set_setpointH.configuration && Serv.actions.set_setpointH.configuration.maxValue && parseInt(Serv.actions.set_setpointH.configuration.maxValue)) {
					props.maxValue = parseInt(Serv.actions.set_setpointH.configuration.maxValue);
				}
				if(props.minValue && props.maxValue) {
					Serv.getCharacteristic(Characteristic.HeatingThresholdTemperature).setProps(props);	
				}
				props = {};
				if(Serv.actions.set_setpointC && Serv.actions.set_setpointC.configuration && Serv.actions.set_setpointC.configuration.minValue && parseInt(Serv.actions.set_setpointC.configuration.minValue)) {
					props.minValue = parseInt(Serv.actions.set_setpointC.configuration.minValue);
				}
				if(Serv.actions.set_setpointC && Serv.actions.set_setpointC.configuration && Serv.actions.set_setpointC.configuration.maxValue && parseInt(Serv.actions.set_setpointC.configuration.maxValue)) {
					props.maxValue = parseInt(Serv.actions.set_setpointC.configuration.maxValue);
				}
				if(props.minValue && props.maxValue) {
					Serv.getCharacteristic(Characteristic.CoolingThresholdTemperature).setProps(props);	
				}
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);	

				props = {};
				props.validValues=[0];
				if(eqLogic.thermoModes) {
					if(eqLogic.thermoModes.Chauf && eqLogic.thermoModes.Chauf != "NOT") {
						Serv.thermoHC.chauf = {};
						const splitted = eqLogic.thermoModes.Chauf.split('|');
						Serv.thermoHC.chauf.mode_label = splitted[1];
						Serv.thermoHC.chauf.mode_id = splitted[0];
						props.validValues.push(1);
					} else {
						this.log('|info','Mode Chauffage non configuré : il ne sera pas proposé dans Maison');
					}
					if(eqLogic.thermoModes.Clim && eqLogic.thermoModes.Clim != "NOT") {
						Serv.thermoHC.clim = {};
						const splitted = eqLogic.thermoModes.Clim.split('|');
						Serv.thermoHC.clim.mode_label = splitted[1];
						Serv.thermoHC.clim.mode_id = splitted[0];
						props.validValues.push(2);
					} else {
						this.log('|info','Mode Climatisation non configuré : il ne sera pas proposé dans Maison');
					}
					if(eqLogic.thermoModes.Off && eqLogic.thermoModes.Off != "NOT") {
						Serv.thermoHC.off = {};
						const splitted = eqLogic.thermoModes.Off.split('|');
						Serv.thermoHC.off.mode_label = splitted[1];
						Serv.thermoHC.off.mode_id = splitted[0];
					} else {
						this.log('|warning','Pas de config du mode Arrêt : "Éteint" dans Maison ne fera rien');
					}
					thermoAutoConfig(eqLogic.thermoModes.Auto, Serv.thermoHC);
					if (Serv.thermoHC.hideAuto) {
						if (props.validValues.length > 1) {
							props.validValues = props.validValues.filter((v) => v != Characteristic.TargetHeaterCoolerState.AUTO);
						} else { // a thermostat HC needs one target mode
							Serv.thermoHC.hideAuto = false;
							this.log('|warning','Mode Auto masqué mais ni Chauffage ni Climatisation configurés : Auto reste proposé');
						}
					}
				}
				else if(this.myPlugin == "homebridge") {
						this.log('|warning','Pas de config des modes du thermostatHC');
				}
				// Serv.getCharacteristic(Characteristic.CurrentHeatingCoolingState).setProps(props);
				// props.validValues.push(3);
				Serv.getCharacteristic(Characteristic.TargetHeaterCoolerState).setProps(props);
				Serv.cmd_id = cmd.setpointH.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				if(this.useMatter) {matterAccessories.push(this.matter.buildThermostatHCAccessory(eqLogic, Serv, eqLogic.name));}
				HBservices.push(HBservice);
				HBservice = null;
			});
		}
		if (eqLogic.services.mode) {
			let modeState=null;
			eqLogic.services.mode.forEach((cmd) => {
				if (!cmd.state) {return;}
				HBservice = {
					controlService : new Service.CustomService(eqLogic.name),
					characteristics : [Characteristic.GenericSTRING],
				};
				const Serv = HBservice.controlService;
				
				Serv.addCharacteristic(Characteristic.GenericSTRING);
				Serv.getCharacteristic(Characteristic.GenericSTRING).displayName = cmd.state.name;
				
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.state=cmd.state;
				modeState=cmd.state;
				Serv.cmd_id = cmd.state.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				HBservices.push(HBservice);
				HBservice = null;
			});
			if(modeState) {
				var set_state_previous = null;
				eqLogic.services.mode.forEach((cmd) => {
					if (!cmd.set_state) {return;}
					cmd.set_state.forEach((set_action) => {
						var ModeName;
						if(set_action.name.toLowerCase().includes('mode') || set_action.name.toLowerCase().includes('modo')) {
							ModeName = set_action.name;
						} else {
							ModeName = "Mode "+set_action.name;
						}
						HBservice = {
							controlService : new Service.Switch(ModeName),
							characteristics : [Characteristic.On,Characteristic.ConfiguredName],
						};
						const Serv = HBservice.controlService;
						Serv.modeSwitch=set_action.name;
						Serv.eqLogic=eqLogic;
						Serv.actions={};
						Serv.infos={};
						Serv.infos.state=modeState;
						
						Serv.ConfiguredName=ModeName;
						Serv.addCharacteristic(Characteristic.ConfiguredName);
						Serv.getCharacteristic(Characteristic.ConfiguredName).setValue(ModeName);
						
						if(!set_state_previous) {
							eqServicesCopy.mode.forEach((cmd2) => {
								if (cmd2.set_state_previous) {
									Serv.actions.set_state_previous=cmd2.set_state_previous;
									set_state_previous=cmd2.set_state_previous;
								}
							});	
						} else {
							Serv.actions.set_state_previous=set_state_previous;
						}
						
						Serv.cmd_id = modeState.id;
						Serv.eqID = eqLogic.id;
						Serv.subtype = set_action.id || '';
						Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
						
						const set_state_name = set_action.name;
						Serv.actions[set_state_name]={"set_state":set_action};
						
						if(this.useMatter) {matterAccessories.push(this.matter.buildModeAccessory(eqLogic, Serv, ModeName));}
						HBservices.push(HBservice);
						HBservice = null;
					});
				});
			} else {
				this.log('|warning','Vous utilisez le type générique Mode en dehors du plugin Mode !');	
			}
		}
		if (eqLogic.services.siren) {
			eqLogic.services.siren.forEach((cmd) => {
				if (!cmd.state) {return;}
				HBservice = {
					controlService : new Service.SecuritySystem(eqLogic.name),
					characteristics : [Characteristic.SecuritySystemCurrentState, Characteristic.SecuritySystemTargetState],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.state=cmd.state;
				Serv.siren=true;

				eqServicesCopy.siren.forEach((cmd2) => {
					if (cmd2.on) {
						Serv.actions.on=cmd2.on;
					} else if (cmd2.off) {
						Serv.actions.off=cmd2.off;
					}
				});
				
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				// Serv.getCharacteristic(Characteristic.SecuritySystemCurrentState).setProps({validValues:[3,4]});
				Serv.getCharacteristic(Characteristic.SecuritySystemTargetState).setProps({validValues:[3]});
				Serv.cmd_id = cmd.state.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				HBservices.push(HBservice);
				HBservice = null;
			});
		}
		if (eqLogic.services.alarm) {
			eqLogic.services.alarm.forEach((cmd) => {
				if (!cmd.enable_state) {return;}
				HBservice = {
					controlService : new Service.SecuritySystem(eqLogic.name),
					characteristics : [Characteristic.SecuritySystemCurrentState, Characteristic.SecuritySystemTargetState],
				};
				const Serv = HBservice.controlService;
				Serv.eqLogic=eqLogic;
				Serv.actions={};
				Serv.infos={};
				Serv.infos.enable_state=cmd.enable_state;
				Serv.alarm={};
				eqServicesCopy.alarm.forEach((cmd2) => {
					if (cmd2.state) {
						Serv.infos.state=cmd2.state;
					} else if (cmd2.mode) {
						Serv.infos.mode=cmd2.mode;
					}
				});
				
				// add Active, Tampered and Defect Characteristics if needed
				HBservice=this.createStatusCharact(HBservice,eqServicesCopy);
				
				var props = {};
				props.validValues=[];
				Serv.hasAlarmModes=false;
				if(eqLogic.alarmModes) {
					if(eqLogic.alarmModes.SetModePresent && eqLogic.alarmModes.SetModePresent != "NOT") {
						Serv.alarm.present = {};
						const splitted = eqLogic.alarmModes.SetModePresent.split('|');
						Serv.alarm.present.mode_label = splitted[1];
						Serv.alarm.present.mode_id = splitted[0];
						props.validValues.push(Characteristic.SecuritySystemTargetState.STAY_ARM);
						Serv.hasAlarmModes=true;
					} else {
						this.log('|info','Mode Domicile/Présence non configuré : il ne sera pas proposé dans Maison');
					}
					if(eqLogic.alarmModes.SetModeAbsent && eqLogic.alarmModes.SetModeAbsent != "NOT") {
						Serv.alarm.away = {};
						const splitted = eqLogic.alarmModes.SetModeAbsent.split('|');
						Serv.alarm.away.mode_label = splitted[1];
						Serv.alarm.away.mode_id = splitted[0];
						props.validValues.push(Characteristic.SecuritySystemTargetState.AWAY_ARM);
						Serv.hasAlarmModes=true;
					} else {
						this.log('|info','Mode À distance/Absence non configuré : il ne sera pas proposé dans Maison');
					}
					if(eqLogic.alarmModes.SetModeNuit && eqLogic.alarmModes.SetModeNuit != "NOT") {
						Serv.alarm.night = {};
						const splitted = eqLogic.alarmModes.SetModeNuit.split('|');
						Serv.alarm.night.mode_label = splitted[1];
						Serv.alarm.night.mode_id = splitted[0];
						props.validValues.push(Characteristic.SecuritySystemTargetState.NIGHT_ARM);
						Serv.hasAlarmModes=true;
					} else {
						this.log('|info','Mode Nuit non configuré : il ne sera pas proposé dans Maison');
					}
				}
				if(this.myPlugin == "homebridge" && !Serv.hasAlarmModes) {
					props.validValues.push(Characteristic.SecuritySystemTargetState.AWAY_ARM);
					this.log('|warning','Pas de config des modes de l\'alarme');
				}
				props.validValues.push(Characteristic.SecuritySystemTargetState.DISARM);
				Serv.getCharacteristic(Characteristic.SecuritySystemTargetState).setProps(props);
				Serv.cmd_id = cmd.enable_state.id;
				Serv.eqID = eqLogic.id;
				Serv.subtype = Serv.subtype || '';
				Serv.subtype = eqLogic.id + '-' + Serv.cmd_id + '-' + Serv.subtype;
				HBservices.push(HBservice);
				HBservice = null;
			});
		}

		if (this.useMatter) {this.matter.attachElectrical(eqLogic, powerMonitors, matterAccessories);} // once every other Matter accessory of the equipment is built

		if (HBservices.length != 0) {
			if (DEV_DEBUG) {this.log('|debug','HBservices : '+JSON.stringify(HBservices));}
			if(this.fakegato) {
				const isLight = (HBserv) => HBserv.controlService.UUID === Service.Lightbulb.UUID;
				const isSwitch = (HBserv) => HBserv.controlService.UUID === Service.Switch.UUID && HBserv.controlService.infos && HBserv.controlService.infos.state && ['SWITCH_STATE','CAMERA_RECORD_STATE'].includes(HBserv.controlService.infos.state.generic_type);
				const onOff = HBservices.find((HBserv) => isLight(HBserv) || isSwitch(HBserv)); // the one followed by the history
				if(onOff) {
					onOff.characteristics.push(Characteristic.LastActivation);
					onOff.controlService.addCharacteristic(Characteristic.LastActivation);
				}
				// after the others, so that what they already recorded keeps its type
				// (not for the leak sensors : Eve takes them for an Eve Water Guard and hides them from the room)
				if(!eqLogic.hasLogging && HBservices.some(isLight)) {
					eqLogic.loggingService = {type:'switch', options:{storage:'fs',path:this.pathHomebridgeConf},subtype:eqLogic.id+'-history',cmd_id:eqLogic.id};
					eqLogic.hasLogging=true;
				}
			}
			createdAccessory = this.createAccessory(HBservices, eqLogic);
			this.addAccessory(createdAccessory);
			HBservices = [];
			if (this.useMatter && matterAccessories.length) {this.matter.registerAccessories(matterAccessories);}
		}
		else
		{
			this.log('│ Accessoire sans Type Générique d\'Etat');
			createdAccessory = this.createAccessory([], eqLogic); // create a cached lookalike object for unregistering it
			this.delAccessory(createdAccessory, false, 'plus de type générique utilisable');
		}
		this.log('└─────────');
	}
	catch(e){
		if(!opened) {this.log('┌──── ' + this.rooms[eqLogic.object_id] + ' > ' + eqLogic.name + ' (' + eqLogic.id + ')');}
		this.setAside(eqLogic, e);
		this.log('└─────────');
	}		
};

// -- setAside
// -- Desc : an equipment (or scenario) whose creation fails is left aside, without stopping the others. The error is told in its block of the creation log : the plugin shows it in red.
// --        If it was already in Home, its accessory is kept without answer : its room and automations are still there once the error is fixed
// -- Params --
// -- eqLogic : the jeedom eqLogic or scenario
// -- error : the error met
// -- Return : nothing
JeedomPlatform.prototype.setAside = function(eqLogic, error) {
	this.countAside++;
	this.log('|error','Erreur à la création de "'+eqLogic.name+'", laissé de côté : '+(error && error.message ? error.message : error));
	if(error && error.stack) {console.error(error.stack);}
	const accessory = this.accessories[UUIDGen.generate(eqLogic.id + (eqLogic.pseudo || eqLogic.name))];
	if(!accessory) {return;}
	this.log('|info','Déjà dans Maison : il y reste, sans réponse, jusqu\'à la correction');
	const noResponse = () => {throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);};
	for(const service of servicesOf(accessory)) {
		for(const characteristic of service.characteristics) {
			if(characteristic.props.perms.includes(Perms.PAIRED_READ)) {characteristic.onGet(noResponse);}
			if(characteristic.props.perms.includes(Perms.PAIRED_WRITE)) {characteristic.onSet(noResponse);}
		}
	}
	if(this.useMatter) {this.matter.keepCached(accessory);}
	accessory.reviewed = true; // not for the RAMASSE-MIETTES
	accessory.aside = true;
};

// -- servicesOf
// -- Desc : the services of an accessory, without the one describing it
function servicesOf(accessory) {
	return accessory.services.filter((service) => service.UUID !== Service.AccessoryInformation.UUID);
}

JeedomPlatform.prototype.adaptiveLightingSupport = function() {
	if(this.adaptiveEnabled) {
		return (this.api.versionGreaterOrEqual && this.api.versionGreaterOrEqual('v1.3.0-beta.23'));
	} else {
		return false;	
	}
};

// -- createStatusCharact
// -- Desc : Create StatusTampered, StatusFault and StatusActive Characteristics if exists
// -- Params --
// -- HBservice : translated homebridge service
// -- eqLogic : the jeedom eqLogic
JeedomPlatform.prototype.createStatusCharact = function(HBservice,services) {
	const Serv = HBservice.controlService;
	Serv.statusArr = {};
	let sabotage,defect,status_active;
	if(services.sabotage) {
		for(const s in services.sabotage) { if(services.sabotage[s] !== null) {sabotage=services.sabotage[s];break;} }
		if(sabotage) {
			HBservice.characteristics.push(Characteristic.StatusTampered);
			Serv.addCharacteristic(Characteristic.StatusTampered);
			Serv.statusArr.sabotage =sabotage.sabotage;
			Serv.sabotageInverted = 0;
			if(sabotage.sabotage.display) {
				Serv.sabotageInverted = sabotage.sabotage.display.invertBinary;
			}
		}
	}
	if(services.defect) {
		for(const s in services.defect) { if(services.defect[s] !== null) {defect=services.defect[s]; break;} }
		if(defect) {
			HBservice.characteristics.push(Characteristic.StatusFault);
			Serv.addCharacteristic(Characteristic.StatusFault);
			Serv.statusArr.defect=defect.defect;
		}
	}
	if(services.status_active) {
		for(const s in services.status_active) { if(services.status_active[s] !== null) {status_active=services.status_active[s]; break;} }
		if(status_active) {
			HBservice.characteristics.push(Characteristic.StatusActive);
			Serv.addCharacteristic(Characteristic.StatusActive);
			Serv.statusArr.status_active=status_active.status_active;
		}
	}
	return HBservice;
};

// -- createAccessory
// -- Desc : Create the JeedomBridgedAccessory object
// -- Params --
// -- HBservices : translated homebridge services
// -- eqLogic : the jeedom eqLogic
JeedomPlatform.prototype.createAccessory = function(HBservices, eqLogic) {
	
	const accessory = new JeedomBridgedAccessory(HBservices);
	accessory.platform = this;
	accessory.log = this.log;
	accessory.name = eqLogic.name;

	accessory.UUID = UUIDGen.generate(eqLogic.id + accessory.name);
	accessory.context = {};
	accessory.context.uniqueSeed = eqLogic.id + accessory.name;
	accessory.context.eqLogic = eqLogic;
	
	accessory.model = ((eqLogic.eqType_name == "jeelink" && eqLogic.real_eqType) ? eqLogic.eqType_name+':'+eqLogic.real_eqType : eqLogic.eqType_name);
	accessory.manufacturer = this.rooms[eqLogic.object_id] +'>'+eqLogic.origName+((eqLogic.pseudo)?' ('+accessory.name+')':'');
	accessory.serialNumber = '<'+eqLogic.id+(eqLogic.logicalId && typeof eqLogic.logicalId === 'string' ? '-'+eqLogic.logicalId.replace(/\//g,'\\') : '')+'-'+this.config.name+'>';
	accessory.services_add = HBservices;
	return accessory;
};

// -- delAccessory
// -- Desc : deleting an Accessory from homebridge (if exists) and the local list
// -- Params --
// -- jeedomAccessory : JeedomBridgedAccessory to delete
// -- silence : flag for logging or not
// -- Return : nothing
JeedomPlatform.prototype.delAccessory = function(jeedomAccessory,silence=false,reason='') {
	let existingAccessory;
	try{
		if (!jeedomAccessory) {
			return;
		}
		if(!silence) {this.log('|debug',' Vérification d\'existance de l\'accessoire dans le cache Homebridge...');}
		existingAccessory = this.existingAccessory(jeedomAccessory.UUID,silence);
		if(existingAccessory)
		{
			if(!silence) {this.log('│ Suppression de l\'accessoire (' + jeedomAccessory.name + ')');}
			this.api.unregisterPlatformAccessories('homebridge-jeedom', 'Jeedom', [existingAccessory]);
			if(this.useMatter) {this.matter.unregisterForAccessory(existingAccessory);} // its Matter accessories are found from the cached services' subtypes
			delete this.accessories[jeedomAccessory.UUID];
			existingAccessory.reviewed=true;
			this.history.push({action:'removed', accessory:existingAccessory, reason});
		}
		else if(!silence) {
			this.log('│  KO  : Accessoire Ignoré');
		}
	}
	catch(e){
		this.log('|error','Suppression impossible : '+(e && e.message ? e.message : e));
		console.error(e.stack);
	}
};

// -- sameSource
// -- Desc : do these two accessories come from the same equipment, or the same scenario (their ids overlap) ?
// -- Params --
// -- a, b : accessories
// -- Return : boolean
function sameSource(a, b) {
	const [A, B] = [a, b].map((accessory) => accessory.context && accessory.context.eqLogic);
	return Boolean(A && B) && String(A.id) === String(B.id) && (A.eqType_name === 'Scenario') === (B.eqType_name === 'Scenario');
}

// -- notSentReason
// -- Desc : why an equipment or a scenario isn't in HomeKit, for the history
// -- Params --
// -- source : eqLogic or scenario from Jeedom
// -- Return : string
function notSentReason(source) {
	if ((source.isEnable === undefined ? source.isActive : source.isEnable) != '1') {return 'désactivé dans Jeedom';}
	if (source.object_id == null) {return 'plus dans une pièce';}
	return 'plus coché pour Homebridge';
}

// -- goneReason
// -- Desc : why a cached accessory wasn't built during this start, for the history (a new name is seen by writeHistory)
// -- Params --
// -- accessory : cached accessory
// -- Return : string
JeedomPlatform.prototype.goneReason = function(accessory) {
	const old = (accessory.context && accessory.context.eqLogic) || {};
	const isScenario = old.eqType_name === 'Scenario';
	const source = this.sources[isScenario ? 'scenarios' : 'devices'].find((candidate) => String(candidate.id) === String(old.id));
	if (!source) {return isScenario ? 'plus envoyé par Jeedom (scénario supprimé ou pièce décochée)' : 'plus envoyé par Jeedom (équipement supprimé, plugin désactivé ou pièce décochée)';}
	const isSent = (source.isEnable === undefined ? source.isActive : source.isEnable) == '1' && source.object_id != null && source.sendToHomebridge != '0';
	return isSent ? 'nom changé' : notSentReason(source);
};

// -- writeHistory
// -- Desc : add the accessories added, removed or recreated during this start to the log homebridge_historique (kept from one start to the next)
// -- Return : nothing
JeedomPlatform.prototype.writeHistory = function() {
	try {
		const added = this.history.filter((change) => change.action === 'added');
		const removed = this.history.filter((change) => change.action === 'removed');
		const label = (accessory) => {
			const source = (accessory.context && accessory.context.eqLogic) || {};
			const room = this.rooms[source.object_id];
			return (room ? room+' > ' : '')+accessory.displayName+(source.id ? ' ('+(source.eqType_name === 'Scenario' ? 'scénario ' : '')+source.id+')' : '');
		};
		const lines = [];
		for (const {accessory, reason} of removed) {
			const again = added.findIndex((change) => sameSource(change.accessory, accessory));
			if (again !== -1) {
				const [{accessory:newAccessory}] = added.splice(again, 1);
				lines.push('Recréé : '+label(newAccessory)+', nom changé (« '+accessory.displayName+' » avant)');
			} else {
				lines.push('Retiré : '+label(accessory)+', '+reason);
			}
		}
		if (this.emptyCache && added.length) { // first start, or bridge repaired : one line is enough
			lines.push('Cache vide au démarrage : '+added.length+' accessoire'+(added.length>1 ? 's' : '')+' ajouté'+(added.length>1 ? 's' : ''));
		} else {
			added.forEach(({accessory}) => {lines.push('Ajouté : '+label(accessory));});
		}
		this.history = [];
		this.appendHistory(lines);
	}
	catch(e) {
		this.log('warning','Historique des accessoires non enregistré : '+(e && e.message ? e.message : e));
	}
};

// -- appendHistory
// -- Desc : add dated lines to the log homebridge_historique, its oldest lines are dropped
// -- Params --
// -- lines : strings
// -- Return : nothing
JeedomPlatform.prototype.appendHistory = function(lines) {
	try {
		if (!lines.length) {return;}
		const now = new Date();
		const two = (n) => String(n).padStart(2,'0');
		const date = '['+now.getFullYear()+'-'+two(now.getMonth()+1)+'-'+two(now.getDate())+' '+two(now.getHours())+':'+two(now.getMinutes())+':'+two(now.getSeconds())+'] ';
		fs.appendFileSync(this.historyFile, lines.map((line) => date+line+'\n').join(''));
		const all = fs.readFileSync(this.historyFile,'utf8').split('\n').filter(Boolean);
		if (all.length > HISTORY_MAX_LINES) { // rewritten only when too long, and then shortened enough not to do it at each start (SD cards)
			fs.writeFileSync(this.historyFile, all.slice(-HISTORY_KEPT_LINES).join('\n')+'\n');
		}
	}
	catch(e) {
		this.log('warning','Historique des accessoires non enregistré : '+(e && e.message ? e.message : e));
	}
};

// -- warnRenamed
// -- Desc : the accessory UUID comes from the eqLogic id + its name (or pseudo): a renamed eqLogic gets a new accessory,
// --        the old one (same eqLogic id, other name) is still in the cache until the garbage collector removes it
// -- Params --
// -- jeedomAccessory : new JeedomBridgedAccessory
// -- Return : nothing
JeedomPlatform.prototype.warnRenamed = function(jeedomAccessory) {
	try{
		for (const uuid in this.accessories) {
			if (!this.accessories.hasOwnProperty(uuid) || uuid === jeedomAccessory.UUID) {continue;}
			const cached = this.accessories[uuid];
			if (cached.reviewed || !sameSource(cached, jeedomAccessory)) {continue;}
			const oldName = cached.context.eqLogic.name || cached.displayName;
			if (!oldName || oldName === jeedomAccessory.name) {continue;}
			this.log('|warning','Nom changé (« '+oldName+' » → « '+jeedomAccessory.name+' ») : l\'accessoire est recréé, replacez-le dans sa pièce et vérifiez vos automatisations');
			return;
		}
	}
	catch(e){
		this.log('debug','│ Vérification du renommage impossible :',e);
	}
};

// -- addAccessory
// -- Desc : adding or updating an Accessory to homebridge and local list
// -- Params --
// -- jeedomAccessory : JeedomBridgedAccessory to add
// -- Return : nothing
JeedomPlatform.prototype.addAccessory = function(jeedomAccessory) {
	let HBAccessory, cachedServices;
	let isNewAccessory = false;
	try{
		const services2Add = jeedomAccessory.services_add;
		this.log('|debug'," Vérification d'existance de l'accessoire dans le cache Homebridge...");
		HBAccessory = this.existingAccessory(jeedomAccessory.UUID);
		if (!HBAccessory) {
			this.log('│ Nouvel accessoire (' + jeedomAccessory.name + ')');
			this.warnRenamed(jeedomAccessory);
			isNewAccessory = true;
			HBAccessory = new Accessory(jeedomAccessory.name, jeedomAccessory.UUID);
			jeedomAccessory.initAccessory(HBAccessory);
			this.accessories[jeedomAccessory.UUID] = HBAccessory;
		}
		let numberOpened,lastAct,lastOnAct,doorTimes,resetTotal;
		if(this.fakegato) {
			lastOnAct = HBAccessory.context && HBAccessory.context.eqLogic && HBAccessory.context.eqLogic.lastOnAct || 0;
			doorTimes = HBAccessory.context && HBAccessory.context.eqLogic && HBAccessory.context.eqLogic.doorTimes || jeedomAccessory.context.eqLogic.doorTimes || {}; // the last one : new accessory, already counting
			resetTotal = HBAccessory.context && HBAccessory.context.eqLogic && HBAccessory.context.eqLogic.resetTotal || 0;
			numberOpened = HBAccessory.context && HBAccessory.context.eqLogic && HBAccessory.context.eqLogic.numberOpened || 0;
			lastAct = HBAccessory.context && HBAccessory.context.eqLogic && HBAccessory.context.eqLogic.lastAct || 0;
		}
		HBAccessory.context = jeedomAccessory.context;
		if(this.fakegato) {
			HBAccessory.context.eqLogic.numberOpened=numberOpened;
			HBAccessory.context.eqLogic.lastAct=lastAct;
			HBAccessory.context.eqLogic.lastOnAct=lastOnAct;
			HBAccessory.context.eqLogic.doorTimes=doorTimes;
			HBAccessory.context.eqLogic.resetTotal=resetTotal;
		} else {
			HBAccessory.context.eqLogic.numberOpened=undefined;
			HBAccessory.context.eqLogic.lastAct=undefined;
			HBAccessory.context.eqLogic.lastOnAct=undefined;
			HBAccessory.context.eqLogic.doorTimes=undefined;
			HBAccessory.context.eqLogic.resetTotal=undefined;
			if (!this.eveFilesRemoved) { // once is enough
				this.eveFilesRemoved = true;
				require('child_process').exec('sudo rm -f '+this.pathHomebridgeConf+'*_persist.json');
			}
		}
		
		if(!isNewAccessory) {
			cachedServices = servicesOf(HBAccessory);
			const cachedValues=jeedomAccessory.delServices(HBAccessory);
			jeedomAccessory.addServices(HBAccessory,services2Add,cachedValues);
		}

		if(this.fakegato && HBAccessory.context.eqLogic.hasLogging && HBAccessory.context.eqLogic.loggingService) {
			if(DEV_DEBUG) {
				HBAccessory.log = {};
				HBAccessory.log.debug = function()	{
					const args = [].slice.call(arguments, 0);
					args.unshift('debug');
					return this.log.apply(this,args);
				}.bind(this);
			}
			this.startEveHistory(HBAccessory, services2Add);
		}

		if(HBAccessory.context.eqLogic.hasAdaptive) {
			const adaptiveLightingController = new AdaptiveLightingController(HBAccessory.getService(Service.Lightbulb));
			HBAccessory.configureController(adaptiveLightingController);
			HBAccessory.adaptiveLightingController = adaptiveLightingController;
		} else {
			HBAccessory.adaptiveLightingController = null;
		}
		
		if (isNewAccessory) {
			this.log('│  OK  : Ajout de l\'accessoire (' + jeedomAccessory.name + ')');
			this.api.registerPlatformAccessories('homebridge-jeedom', 'Jeedom', [HBAccessory]);
			this.history.push({action:'added', accessory:HBAccessory});
		}else{
			this.log('│  OK  : Mise à jour de l\'accessoire (' + jeedomAccessory.name + ')');
			this.api.updatePlatformAccessories([HBAccessory]);
		}
		HBAccessory.on('identify', (paired, callback) => {
			this.log(HBAccessory.displayName, "->Identifié!!! (HomeKit)");
			this.jeedomClient.notifyIdentify(HBAccessory.displayName, 'HomeKit');
			if(typeof callback === 'function') {callback();}
		});
		HBAccessory.reviewed = true;
	}
	catch(e){
		// half built : a new one is forgotten, one from the cache gets its services back
		const halfBuilt = HBAccessory ? servicesOf(HBAccessory) : [];
		this.updateSubscriptions = this.updateSubscriptions.filter((subscription) => !halfBuilt.includes(subscription.service));
		if (isNewAccessory) {
			delete this.accessories[jeedomAccessory.UUID];
		} else if (cachedServices) {
			halfBuilt.forEach((service) => {HBAccessory.removeService(service);});
			cachedServices.forEach((service) => {HBAccessory.addService(service);});
		}
		throw e; // told by setAside
	}
};

// -- existingAccessory
// -- Desc : check if the accessory exists in the local list
// -- Params --
// -- UUID : UUID to find
// -- silence : flag for logging or not
// -- Return : nothing
JeedomPlatform.prototype.existingAccessory = function(UUID,silence=false) {
	for (const key of Object.keys(this.accessories)) {
		if (this.accessories[key].UUID == UUID) {
			if(!silence) {this.log('|debug',' Accessoire déjà existant dans le cache Homebridge');}
			return this.accessories[key];
		}
	}
	if(!silence) {this.log('|debug',' Accessoire non existant dans le cache Homebridge');}
	return null;
};

// -- configureAccessory
// -- Desc : Launched by Homebridge on the beginning, bind the event to the accessory found in the cache
// -- Params --
// -- accessory : the accessory to configure
// -- Return : nothing
// -- configureMatterAccessory
// -- Desc : called by Homebridge for each Matter accessory restored from its cache (the Matter counterpart of configureAccessory)
JeedomPlatform.prototype.configureMatterAccessory = function(accessory) {
	if(this.useMatter) {this.matter.rememberCached(accessory);}
};

JeedomPlatform.prototype.configureAccessory = function(accessory) {
	try{
		// this.log('debug',JSON.stringify(accessory).replace("\n",""));
		if(!accessory.context)// || !accessory.context.eqLogic)
		{
			// Remove this invalid device from the cache.
			this.log('debug','L\'accessoire est invalide, on le retire du cache Homebridge :',accessory.displayName);
			try {
				this.api.unregisterPlatformAccessories('homebridge-jeedom', 'Jeedom', [accessory]);
			} catch (e) {
				this.log('error',"#45 Impossible de supprimer l'accessoire !" , e);
			}
			return;
		}
		
		this.log('debug','Accessoire en cache: ' + accessory.displayName);
		this.accessories[accessory.UUID] = accessory;
		// accessory.reachable = true;
	}
	catch(e){
		this.log('error','Erreur de la fonction configureAccessory :',e);
		console.error(e.stack);
		hasError=true;
	}
};

// -- bindCharacteristicEvents
// -- Desc : bind the set and get event to the characteristic
// -- Params --
// -- characteristic : characteristic to bind event to
// -- service : service of the characteristic
// -- Return : nothing
JeedomPlatform.prototype.bindCharacteristicEvents = function(characteristic, service) {
	/* if (characteristic.UUID != Characteristic.PositionState.UUID) { */this.updateSubscriptions.push({service, characteristic});// }
	if (characteristic.props.perms.includes(Perms.PAIRED_WRITE)) {
		characteristic.onSet((value, context) => {
			if (context !== 'fromJeedom' && context !== 'fromSetValue') { // from Homekit
				this.log('info','[Commande d\'Homekit]','Nom:'+characteristic.displayName+'('+characteristic.UUID+'):'+characteristic.value+'->'+value,'\t\t\t\t\t|||characteristic:'+JSON.stringify(characteristic));
				this.setAccessoryValue(value,characteristic,service);
			} else {
				this.log('info','[Commande de Jeedom]','Nom:'+characteristic.displayName+'('+characteristic.UUID+'):'+value,'\t\t\t\t\t|||context:'+JSON.stringify(context),'characteristic:'+JSON.stringify(characteristic));
			}
		});
	}
	characteristic.onGet(() => {
		let returnValue = this.getAccessoryValue(characteristic, service);
		if(returnValue !== undefined && returnValue !== 'no_response') {
			returnValue = sanitizeValue(returnValue,characteristic);
			this.log('info','[Demande d\'Homekit]','Nom:'+service.displayName+'>'+characteristic.displayName+'='+characteristic.value,'('+returnValue+')','\t\t\t\t\t|||characteristic:'+JSON.stringify(characteristic));
			return returnValue;
		} else if(returnValue === 'no_response') {
			throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
		} else {
			return null;
		}
	});
	
	if (this.fakegato) {
		characteristic.on('change', (change) => {
			if (change && change.oldValue === change.newValue) {return;} // also emitted when Jeedom sends the same value again (power of a light...)
			this.changeAccessoryValue(characteristic, service);
		});
	}
};

// -- setAccessoryValue
// -- Desc : set the value of an accessory in Jeedom
// -- Params --
// -- value : the value to set
// -- characteristic : characteristic to get the value from
// -- service : service in which the characteristic is
// -- Return : nothing
JeedomPlatform.prototype.setAccessoryValue = function(value, characteristic, service) {
	try{
		var action,rgb,cmdId;
		switch (characteristic.UUID) {
			case Characteristic.ConfiguredName.UUID :
				this.log('debug','Set ConfiguredName - do nothing');
			break;
			case Characteristic.ResetTotal.UUID :
				this.log('info','--Reset Graphiques Reçu');
				service.eqLogic.numberOpened = 0;
				service.eqLogic.doorTimes = {};
				service.eqLogic.resetTotal = value;
				this.saveLater(service);
			break;
			case Characteristic.Char118.UUID :
			case Characteristic.Char119.UUID :
				this.log('debug','Durée ouvert/fermé : seule la remise à zéro est prise en compte');
			break;
			case Characteristic.On.UUID :
				if(service.infos.scenario) {
					if(value == 0) {
						// off
						action = 'stop';
						cmdId = service.cmd_id;
						
						this.jeedomClient.executeScenarioAction(cmdId, action).then((response) => {
							this.log('info','[Commande Scenario envoyée à Jeedom]','cmdId:' + cmdId,'action:' + action,'response:'+JSON.stringify(response));
						}).catch((err) => {
							this.log('error','Erreur à l\'envoi de la commande Scenario ' + action + ' vers ' + cmdId , err);
							if(err && err.stack) { console.error(err.stack); }
						});
					} else {
						// on
						action = 'run';
						cmdId = service.cmd_id;
						
						this.jeedomClient.executeScenarioAction(cmdId, action).then((response) => {
							this.log('info','[Commande Scenario envoyée à Jeedom]','cmdId:' + cmdId,'action:' + action,'response:'+JSON.stringify(response));
						}).catch((err) => {
							this.log('error','Erreur à l\'envoi de la commande Scenario ' + action + ' vers ' + cmdId , err);
							if(err && err.stack) { console.error(err.stack); }
						});
					}
				} else if (service.actions.Push){
					if(value == 1) {
						this.command('Pushed', null, service);
						setTimeout(() => {
							characteristic.updateValue(sanitizeValue(false,characteristic), undefined, 'fromSetValue');
						}, 100);
					}	
				} else if (service.modeSwitch) { // modes plugin
					if(value == 0) {// turnOff
						// execute set mode Previous
						this.log('debug','info about previous mode',service);
						this.command('modeSetPrevious', null, service);
					} else {// turnOn
						this.log('debug','info about mode',service);
						this.command('modeSet', null, service);
					}
				} else {
					if(service.eqLogic.hasAdaptive) {
						if(service.eqLogic.doesLightOnWhenTempColIsChanged) {
							if(value == 0) {
								this.findAccessoryByService(service).adaptiveLightingController.disableAdaptiveLighting();
							}
						}
					}
					if(value == 0) {
						// if we want to turn the switch off
						if(service.actions.off) {
							this.command('turnOff', null, service);
						} else if(service.actions.slider && service.LightType) {
							this.command('setValueBright', 0, service);
						} else {
							this.command('turnOff', null, service);
						}
					} else {
						// if we want to turn the switch on
						const _doNothing=null;
						if(service.actions.on) {
							this.command('turnOn', null, service);
						} else if(service.actions.slider && service.LightType) {
							this.command('setValueBright', service.maxBright, service);
						} else {
							this.command('turnOn', null, service);
						}
					}
				}
			break;	
			case Characteristic.Active.UUID :
				if(service.thermoHC) {
					// thermostat HC : no ON/OFF command, turning it off is its Off mode, turning it on is its last target mode (heat / cool / auto).
					// Apple Home sends Active and the chosen mode together (in any order) : turning on waits, and does nothing if a mode was just sent.
					if (value == Characteristic.Active.INACTIVE) {
						this.command('TargetHeaterCoolerState', HC_TARGET_OFF, service);
					} else {
						setTimeout(() => {
							if (Date.now() - (service.hcTargetSetAt || 0) < 2000) {return;}
							this.command('TargetHeaterCoolerState', hcLastTarget(service), service);
						}, 500);
					}
				} else {
					this.command(value == 0 ? 'turnOff' : 'turnOn', null, service);
				}
			break;
			case Characteristic.LockPhysicalControls.UUID :				
				this.command(value == 0 ? 'turnOff' : 'turnOn', null, service);
			break;
			case Characteristic.SetDuration.UUID :
				this.command('setDuration', value, service);
			break;
			case Characteristic.Mute.UUID :
				this.command(value == 0 ? 'Unmute' : 'Mute', null, service);
			break;
			case Characteristic.TargetTemperature.UUID :
				if (Math.abs(value - characteristic.value) >= 0.5) {
					value = parseFloat((Math.round(value / 0.5) * 0.5).toFixed(1));
					this.command('setTargetLevel', value, service);
				} else {
					value = characteristic.value;
				}
				setTimeout(() => {
					characteristic.updateValue(sanitizeValue(value,characteristic), undefined, 'fromSetValue');
				}, 100);
			break;
			case Characteristic.CoolingThresholdTemperature.UUID :
				if (Math.abs(value - characteristic.value) >= 0.5) {
					value = parseFloat((Math.round(value / 0.5) * 0.5).toFixed(1));
					this.command('setTargetLevelC', value, service);
				} else {
					value = characteristic.value;
				}
				setTimeout(() => {
					characteristic.updateValue(sanitizeValue(value,characteristic), undefined, 'fromSetValue');
				}, 100);			
			break;
			case Characteristic.HeatingThresholdTemperature.UUID :
				if (Math.abs(value - characteristic.value) >= 0.5) {
					value = parseFloat((Math.round(value / 0.5) * 0.5).toFixed(1));
					this.command('setTargetLevelH', value, service);
				} else {
					value = characteristic.value;
				}
				setTimeout(() => {
					characteristic.updateValue(sanitizeValue(value,characteristic), undefined, 'fromSetValue');
				}, 100);			
			break;
			case Characteristic.TimeInterval.UUID :
				this.command('setTime', value + Math.trunc((new Date()).getTime() / 1000), service);
			break;
			case Characteristic.TargetHeatingCoolingState.UUID :
				this.log('debug','set target mode:',value);
				this.command('TargetHeatingCoolingState', value, service);
			break;
			case Characteristic.TargetHeaterCoolerState.UUID :
				this.log('debug','set target mode:',value);
				service.hcTargetSetAt = Date.now();
				service.hcLastTarget = value;
				this.command('TargetHeaterCoolerState', value, service);
			break;
			case Characteristic.TargetDoorState.UUID :
				if(service.actions.toggle) {
					if(service.actions.toggle.configuration && service.actions.toggle.configuration.hkService == "garage-door-opener") {
						this.log('debug','Reconnu toggle Select de hkControl:',value);
						if(parseInt(value) === 0) {
							this.command('GBtoggleSelect', parseInt(value), service);
						} else { // value === 1
							this.command('GBtoggleSelect', parseInt(value), service);
						}						
					} else if (garageAlreadyThere(this.getAccessoryValue(Characteristic.CurrentDoorState, service), value)) { // a toggle would reverse it (ex. "close all the gates" with one already closed)
						this.log('info','[Portail/Garage]',service.eqLogic.name,'déjà',(parseInt(value) === Characteristic.TargetDoorState.OPEN ? 'ouvert (ou en ouverture)' : 'fermé (ou en fermeture)'),': impulsion non envoyée');
					} else {
						this.command('GBtoggle', 0, service);
					}
				} else if(service.actions.on && parseInt(value) === 0){
					this.command('GBopen', 0, service);
				} else if(service.actions.off && parseInt(value) === 1){
					this.command('GBclose', 0, service);
				}
			break;
			case Characteristic.LockTargetState.UUID :
				if (DEV_DEBUG) {this.log('debug','LockTargetState value :',value);}
				service.target=value;
				action = value === Characteristic.LockTargetState.UNSECURED ? 'unsecure' : 'secure';
				this.command(action, 0, service);
			break;
			case Characteristic.SecuritySystemTargetState.UUID:
				if(service.alarm) {
					this.command('SetAlarmMode', value, service);
				}
			break;
			case Characteristic.TargetPosition.UUID:
				value=parseInt(value);
				if (service.UUID == Service.WindowCovering.UUID) {
					if(service.FlapType=="Closing") { // flap in percent Closing (100% = closed / 0% = open)
						if(service.actions.down && service.actions.up) {
							if (service.actions.slider) {
								if (value === 0) {
									service.Moving=Characteristic.PositionState.DECREASING;
									service.TargetValue=0;
									action = 'flapDown';
									this.log('debug','---------set Blinds action:',action,' soit ',service.TargetValue,'/',100,' : ',positionStateLabel(service.Moving));
								} else if (value === 100) {
									service.Moving=Characteristic.PositionState.INCREASING;
									service.TargetValue=100;
									action = 'flapUp';
									this.log('debug','---------set Blinds action:',action,' soit ',service.TargetValue,'/',100,' : ',positionStateLabel(service.Moving));
								} else {
									action = 'setValue';
									const oldValue = value;
									value = 100 - value;// invert percentage
									value = percentageToRange(value, service.minValue, service.maxValue); // transform from percentage to scale
									if(value > service.infos.state.currentValue) {
										service.Moving=Characteristic.PositionState.DECREASING;
									} else if (value != service.infos.state.currentValue) {
										service.Moving=Characteristic.PositionState.INCREASING;
									} else {
										service.Moving=Characteristic.PositionState.STOPPED;
									}
									service.TargetValue=oldValue;
									this.log('debug','---------set Inverted Blinds Value:',oldValue,'% soit ',value,'/',service.maxValue,' : ',positionStateLabel(service.Moving));
								}
							}
							else if (value < 50) {
								service.Moving=Characteristic.PositionState.DECREASING;
								service.TargetValue=0;
								action = 'flapDown';
								this.log('debug','---------set Blinds action:',action,' soit ',service.TargetValue,'/',100,' : ',positionStateLabel(service.Moving));
							} else {
								service.Moving=Characteristic.PositionState.INCREASING;
								service.TargetValue=100;
								action = 'flapUp';
								this.log('debug','---------set Blinds action:',action,' soit ',service.TargetValue,'/',100,' : ',positionStateLabel(service.Moving));
							}
							
						} else if (service.actions.slider) {
							action = 'setValue';
							const oldValue = value;
							value = 100 - value;// invert percentage
							value = percentageToRange(value, service.minValue, service.maxValue); // transform from percentage to scale
							if(value > service.infos.state.currentValue) {
								service.Moving=Characteristic.PositionState.DECREASING;
							} else if (value != service.infos.state.currentValue) {
								service.Moving=Characteristic.PositionState.INCREASING;
							} else {
								service.Moving=Characteristic.PositionState.STOPPED;
							}
							service.TargetValue=oldValue;
							this.log('debug','---------set Inverted Blinds Value:',oldValue,'% soit ',value,'/',service.maxValue,' : ',positionStateLabel(service.Moving));
						}
					} else if (service.FlapType=="Opening") { // flap in percent Opening (100% = open / 0% = closed)
						if(service.actions.down && service.actions.up) {
							if (service.actions.slider) {
								if (value === 0) {
									service.Moving=Characteristic.PositionState.DECREASING;
									service.TargetValue=0;
									action = 'flapDown';
									this.log('debug','---------set Blinds action:',action,' soit ',service.TargetValue,'/',100,' : ',positionStateLabel(service.Moving));
								} else if (value === 100) {
									service.Moving=Characteristic.PositionState.INCREASING;
									service.TargetValue=100;
									action = 'flapUp';
									this.log('debug','---------set Blinds action:',action,' soit ',service.TargetValue,'/',100,' : ',positionStateLabel(service.Moving));
								} else {
									action = 'setValue';
									const oldValue = value;
									value = percentageToRange(value, service.minValue, service.maxValue); // transform from percentage to scale
									if(value > service.infos.state.currentValue) {
										service.Moving=Characteristic.PositionState.INCREASING;
									} else if (value != service.infos.state.currentValue) {
										service.Moving=Characteristic.PositionState.DECREASING;
									} else {
										service.Moving=Characteristic.PositionState.STOPPED;
									}
									service.TargetValue=oldValue;
									this.log('debug','---------set Blinds Value:',oldValue,'% soit ',value,'/',service.maxValue,' : ',positionStateLabel(service.Moving));
								}
							}
							else if (value < 50) {
								service.Moving=Characteristic.PositionState.DECREASING;
								service.TargetValue=0;
								action = 'flapDown';
								this.log('debug','---------set Blinds action:',action,' soit ',service.TargetValue,'/',100,' : ',positionStateLabel(service.Moving));
							} else {
								service.Moving=Characteristic.PositionState.INCREASING;
								service.TargetValue=100;
								action = 'flapUp';
								this.log('debug','---------set Blinds action:',action,' soit ',service.TargetValue,'/',100,' : ',positionStateLabel(service.Moving));
							}
						}
						else if (service.actions.slider) {
							action = 'setValue';
							const oldValue = value;
							value = percentageToRange(value, service.minValue, service.maxValue); // transform from percentage to scale
							if(value > service.infos.state.currentValue) {
								service.Moving=Characteristic.PositionState.INCREASING;
							} else if (value != service.infos.state.currentValue) {
								service.Moving=Characteristic.PositionState.DECREASING;
							} else {
								service.Moving=Characteristic.PositionState.STOPPED;
							}
							service.TargetValue=oldValue;
							this.log('debug','---------set Blinds Value:',oldValue,'% soit ',value,'/',service.maxValue,' : ',positionStateLabel(service.Moving));
						}
					}
					

					this.command(action, value, service);
				}
				if (service.UUID == Service.Window.UUID) {
					if(service.actions.down && service.actions.up) {
						if (service.actions.slider) {
							if (value === 0) {
								service.Moving=Characteristic.PositionState.DECREASING;
								service.TargetValue=0;
								action = 'windowDown';
								this.log('debug','---------set WindowMoto action:',action,' soit ',service.TargetValue,'/',100,' : ',positionStateLabel(service.Moving));
							} else if (value === 100) {
								service.Moving=Characteristic.PositionState.INCREASING;
								service.TargetValue=100;
								action = 'windowUp';
								this.log('debug','---------set WindowMoto action:',action,' soit ',service.TargetValue,'/',100,' : ',positionStateLabel(service.Moving));
							} else {
								action = 'setValue';
								const oldValue = value;
								value = percentageToRange(value, service.minValue, service.maxValue); // transform from percentage to scale
								if(value > service.infos.state.currentValue) {
									service.Moving=Characteristic.PositionState.INCREASING;
								} else if (value != service.infos.state.currentValue) {
									service.Moving=Characteristic.PositionState.DECREASING;
								} else {
									service.Moving=Characteristic.PositionState.STOPPED;
								}
								service.TargetValue=oldValue;
								this.log('debug','---------set WindowMoto Value:',oldValue,'% soit ',value,'/',service.maxValue,' : ',positionStateLabel(service.Moving));
							}
						}
						else if (value < 50) {
							service.Moving=Characteristic.PositionState.DECREASING;
							service.TargetValue=0;
							action = 'windowDown';
							this.log('debug','---------set WindowMoto action:',action,' soit ',service.TargetValue,'/',100,' : ',positionStateLabel(service.Moving));
						} else {
							service.Moving=Characteristic.PositionState.INCREASING;
							service.TargetValue=100;
							action = 'windowUp';
							this.log('debug','---------set WindowMoto action:',action,' soit ',service.TargetValue,'/',100,' : ',positionStateLabel(service.Moving));
						}
					}
					else if (service.actions.slider) {
						action = 'setValue';
						const oldValue = value;
						value = percentageToRange(value, service.minValue, service.maxValue); // transform from percentage to scale
						if(value > service.infos.state.currentValue) {
							service.Moving=Characteristic.PositionState.INCREASING;
						} else if (value != service.infos.state.currentValue) {
							service.Moving=Characteristic.PositionState.DECREASING;
						} else {
							service.Moving=Characteristic.PositionState.STOPPED;
						}
						service.TargetValue=oldValue;
						this.log('debug','---------set WindowMoto Value:',oldValue,'% soit ',value,'/',service.maxValue,' : ',positionStateLabel(service.Moving));
					}

					this.command(action, value, service);
				}
			break;
			case Characteristic.TargetHorizontalTiltAngle.UUID :
				this.command('setValueHorTilt', value, service);
			break;
			case Characteristic.TargetVerticalTiltAngle.UUID :
				this.command('setValueVerTilt', value, service);
			break;
			case Characteristic.ColorTemperature.UUID :
				this.log('debug',"ColorTemperature set : ",value);
				/* if(service.eqLogic.hasAdaptive) {
					if(this.findAccessoryByService(service).adaptiveLightingController.isAdaptiveLightingActive) {
						this.findAccessoryByService(service).adaptiveLightingController.disableAdaptiveLighting();
					} 
				} */
				if(service.colorTempType=="kelvin")	{
						value = parseInt(1000000/value);
						this.log('debug',"Conversion en mired : ",value);
				} 
				this.command('setValueTemp', value, service);
			break;
			case Characteristic.Hue.UUID :
				this.log('debug',"Hue set : ",value);
				// this.command("setValue",value,service);
				/* if(service.eqLogic.hasAdaptive) {
					if(this.findAccessoryByService(service).adaptiveLightingController.isAdaptiveLightingActive) {
						this.findAccessoryByService(service).adaptiveLightingController.disableAdaptiveLighting();
					} 
				} */
				rgb = this.updateJeedomColorFromHomeKit(value, null, null, service);
				this.syncColorCharacteristics(rgb, service);
			break;
			case Characteristic.Saturation.UUID :
				this.log('debug',"Sat set : ",value);
				// this.command("setValue",value,service);
				/* if(service.eqLogic.hasAdaptive) {
					if(this.findAccessoryByService(service).adaptiveLightingController.isAdaptiveLightingActive) {
						this.findAccessoryByService(service).adaptiveLightingController.disableAdaptiveLighting();
					} 
				} */
				rgb = this.updateJeedomColorFromHomeKit(null, value, null, service);
				this.syncColorCharacteristics(rgb, service);
			break;
			case Characteristic.Brightness.UUID : {
				// l'état des lampes venant de Jeedom est ignoré pendant le réglage, jusqu'à 0,9 s après le dernier (même temps que la temporisation de la commande)
				this.settingLight=true;
				clearTimeout(this.settingLightTimer);
				this.settingLightTimer = setTimeout(() => {this.settingLight=false;},900);
				const maxJeedom = parseInt(service.maxBright) || 100;
				value = parseInt(value);
				const oldValue=value;
				if(maxJeedom) {
					value = Math.round((value / 100)*maxJeedom);
				}
				this.log('debug','---------set Bright:',oldValue,'% soit',value,' / ',maxJeedom);
				// pre-change cache !!
				if(service.eqLogic.hasAdaptive) {
					this.log('debug','***Pre-Change Cache !');
					this.jeedomClient.updateModelInfo(service.cmd_id,value,true); // Update cachedModel
				}
				// end !
				this.command('setValueBright', value, service);
			break;}
			case Characteristic.RotationSpeed.UUID : {
				this.settingFan=true;
				const maxJeedomP = parseInt(service.maxPower) || 100;
				value = parseInt(value);
				const oldValueP=value;
				if(maxJeedomP) {
					value = Math.round((value / 100)*maxJeedomP);
				}
				this.log('debug','---------set Power:',oldValueP,'% soit',value,' / ',maxJeedomP);
				this.command('setValue', value, service);
			break;}
			default :
				this.command('setValue', value, service);
			break;
		}
	
	}
	catch(e){
		this.log('error','Erreur de la fonction setAccessoryValue :',e);
		console.error(e.stack);
	}
};

JeedomPlatform.prototype.findAccessoryByService = function(serviceToFind) {
    const targetCmdId = serviceToFind.cmd_id.toString();
    for (const accessory of Object.values(this.accessories)) {
        for (const service of Object.values(accessory.services)) {
            if (service.cmd_id && service.cmd_id.toString() === targetCmdId) {
                return accessory;
            }
        }
    }
};

JeedomPlatform.prototype.changeAccessoryValue = function(characteristic, service) {
		const cmdList = this.jeedomClient.getDeviceCmdFromCache(service.eqID);

		switch (characteristic.UUID) {
			case Characteristic.On.UUID :
				if(this.fakegato && service.testCharacteristic(Characteristic.LastActivation)) { // light, switch or scenario
					service.eqLogic.lastOnAct=this.eveTime(service.eqLogic);
					service.eqLogic.changedSinceStart=true;
					this.saveLater(service);
				}
			break;
			case Characteristic.ContactSensorState.UUID :
				for (const cmd of cmdList) {
					if ((cmd.generic_type == 'OPENING' || cmd.generic_type == 'OPENING_WINDOW') && cmd.id == service.cmd_id) {
						
						if(this.fakegato && service.testCharacteristic(Characteristic.TimesOpened)) {
							const realValue = parseInt(service.invertBinary)==0 ? toBool(cmd.currentValue) : !toBool(cmd.currentValue); // invertBinary ?
							if(realValue === false) {
								service.eqLogic.numberOpened++;
							}
							this.countDoorTime(service, realValue === false);
							service.eqLogic.lastAct=this.eveTime(service.eqLogic);
							service.eqLogic.changedSinceStart=true;
							this.saveLater(service);
						}
						break;
					}
				}
			break;	
			case Characteristic.MotionDetected.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'PRESENCE' && cmd.id == service.cmd_id) {
						if(this.fakegato && service.testCharacteristic(Characteristic.LastActivation)) {
							service.eqLogic.lastAct=this.eveTime(service.eqLogic);
							service.eqLogic.changedSinceStart=true;
							this.saveLater(service);
						}
						break;
					}
				}
			break;				
		}
};

// -- eveTime
// -- Desc : now, as Eve wants it for the last activation : seconds since the first entry of the history
// -- Params --
// -- eqLogic : eqLogic of the accessory
// -- Return : seconds
JeedomPlatform.prototype.eveTime = function(eqLogic) {
	const logging = eqLogic.loggingService;
	const initialTime = logging && typeof logging.getInitialTime === 'function' ? logging.getInitialTime() : undefined;
	return initialTime ? Math.max(0,Math.round(new Date().valueOf() / 1000)-initialTime) : 0;
};

// -- lastActivation
// -- Desc : last activation, as Eve wants it. Eve takes 0 for 2001
// -- Params --
// -- service : Lightbulb, Switch, ContactSensor or MotionSensor service
// -- Return : seconds since the first entry of the history, 0 if there is no history yet
JeedomPlatform.prototype.lastActivation = function(service) {
	const eqLogic = service.eqLogic;
	const known = [Service.Lightbulb.UUID, Service.Switch.UUID].includes(service.UUID) ? eqLogic.lastOnAct : eqLogic.lastAct;
	if (!known) {return this.lastChangeInHistory(service);}
	if (eqLogic.changedSinceStart) {return known;}
	// kept from before the start : can't be after the last change known by Jeedom (repeated values were taken for changes)
	const date = jeedomChangeDate(service);
	const initialTime = date && eqLogic.loggingService && typeof eqLogic.loggingService.getInitialTime === 'function' ? eqLogic.loggingService.getInitialTime() : undefined;
	return initialTime ? Math.min(known, Math.max(1,date-initialTime)) : known;
};

// -- lastChangeInHistory
// -- Desc : last activation when it isn't known yet, from the history or from Jeedom
// -- Params --
// -- service : Lightbulb, Switch, ContactSensor or MotionSensor service
// -- Return : seconds since the first entry of the history, 0 if there is no history yet
JeedomPlatform.prototype.lastChangeInHistory = function(service) {
	const logging = service.eqLogic.loggingService;
	const initialTime = logging && typeof logging.getInitialTime === 'function' ? logging.getInitialTime() : undefined;
	if (!initialTime || !Array.isArray(logging.history)) {return 0;}
	const value = {[Service.ContactSensor.UUID]:'contact', [Service.MotionSensor.UUID]:'motion'}[service.UUID] || 'status';
	const name = EVE_TYPES[logging.accessoryType] ? EVE_TYPES[logging.accessoryType][value] : value;
	const entries = logging.history.filter((entry) => entry && entry.time && entry[name] !== undefined).sort((a, b) => a.time - b.time);
	let first = entries.length - 1; // of the current state
	while (first > 0 && Number(entries[first-1][name]) === Number(entries[first][name])) {first--;}
	let time = first >= 0 ? entries[first].time : undefined;
	if (first <= 0) { // no change left in the history (the oldest entries are overwritten) : Jeedom may know when it was
		const date = jeedomChangeDate(service);
		if (date) { // never after the history, except for the scenarios : Jeedom loses the date of a value with its cache
			time = service.infos.scenario ? date : Math.min(date, time || Infinity);
		}
	}
	return time ? Math.max(1,time-initialTime) : 0;
};

// -- countDoorTime
// -- Desc : count how long a door has been open and closed, shown by the Eve app. The time while Homebridge is stopped isn't counted : its state is unknown
// -- Params --
// -- service : ContactSensor service
// -- isOpen : state from now on
// -- Return : {open, closed} in seconds
JeedomPlatform.prototype.countDoorTime = function(service, isOpen) {
	const eqLogic = service.eqLogic;
	if (!eqLogic.doorTimes) {eqLogic.doorTimes = {};}
	if (!eqLogic.doorTimes[service.subtype]) {eqLogic.doorTimes[service.subtype] = {open:0, closed:0};}
	const times = eqLogic.doorTimes[service.subtype];
	const now = process.uptime(); // doesn't jump when the clock is set
	if (times.start === this.startId) {
		times[times.isOpen ? 'open' : 'closed'] += now - times.since;
	}
	times.start = this.startId;
	times.since = now;
	times.isOpen = isOpen;
	return times;
};

// -- saveLater
// -- Desc : save the number of openings and the last activation in Homebridge's cache, at most once an hour : the whole cache is written
// --        each time (SD cards), and Homebridge also saves it when it stops
// -- Params --
// -- service : a service of the accessory
// -- Return : nothing
JeedomPlatform.prototype.saveLater = function(service) {
	if (this.saveTimer) {return;}
	this.saveTimer = setTimeout(() => {
		this.saveTimer = null;
		const accessory = this.findAccessoryByService(service);
		if (accessory) {this.api.updatePlatformAccessories([accessory]);} // writes all the accessories
	}, 3600*1000);
	this.saveTimer.unref();
};

// -- addEveEntry
// -- Desc : add values to the history shown by the Eve app, only when they change (HomeKit reads them all the time)
// -- Params --
// -- service : service the values come from
// -- values : object with the values, see EVE_CHARACTERISTICS for their names
// -- Return : nothing
JeedomPlatform.prototype.addEveEntry = function(service, values) {
	const logging = this.fakegato && service.eqLogic && service.eqLogic.hasLogging && service.eqLogic.loggingService;
	if (!logging || typeof logging.addEntry !== 'function') {return;}
	if (!logging.known) {logging.known = {};}
	const names = EVE_TYPES[logging.accessoryType];
	const changed = {};
	for (const key of Object.keys(values)) {
		if (names && !names[key]) {continue;} // can't be shown by this type
		// several sensors of the same kind in an equipment : the history follows the first one, mixing them makes no sense
		if (!logging.known[key]) {logging.known[key] = {service:service.subtype};}
		const known = logging.known[key];
		if (values[key] === undefined || known.service !== service.subtype || known.value === values[key]) {continue;}
		known.value = values[key];
		changed[names ? names[key] : key] = values[key];
	}
	if (Object.keys(changed).length) {
		logging.addEntry({time: Math.round(new Date().valueOf() / 1000), ...changed});
	}
};

// -- eveFile
// -- Desc : name of the history file of an accessory, after having taken over the previous one if there is one
// -- Params --
// -- HBAccessory : Homebridge accessory
// -- path : folder of the files
// -- firstType : type of history of the accessory when it isn't combined
// -- isCombined : true if it has several kinds of values (type custom, which has its own file : its values have other names)
// -- Return : name of the file
JeedomPlatform.prototype.eveFile = function(HBAccessory, path, firstType, isCombined) {
	const eqLogic = HBAccessory.context.eqLogic;
	const base = 'eve_'+(eqLogic.eqType_name === 'Scenario' ? 'scenario_' : '')+eqLogic.id;
	const simpleFile = base+'_persist.json';
	const filename = isCombined ? base+'_combi_persist.json' : simpleFile;
	const oldFilename = os.hostname().split('.')[0]+'_'+HBAccessory.displayName.replace(/\//g,'_')+'_persist.json';
	try {
		if (fs.existsSync(path+filename)) {return filename;}
		if (!fs.existsSync(path+simpleFile) && fs.existsSync(path+oldFilename)) {
			const sameName = Object.values(this.accessories).filter((accessory) => accessory.displayName === HBAccessory.displayName);
			if (sameName.length === 1) {
				fs.renameSync(path+oldFilename, path+simpleFile);
			} else { // their histories are mixed in this file
				this.log('|warning','Historique Eve non repris : '+sameName.length+' accessoires s\'appellent « '+HBAccessory.displayName+' » et partageaient le même fichier');
			}
		}
		if (isCombined && fs.existsSync(path+simpleFile)) { // the same values, with the names of the type custom
			const saved = JSON.parse(fs.readFileSync(path+simpleFile,'utf8'));
			saved.history = saved.history.map((entry) => {
				if (!entry || typeof entry !== 'object' || entry.setRefTime) {return entry;}
				const converted = {time:entry.time};
				for (const [name, oldName] of Object.entries(EVE_TYPES[firstType])) {
					if (entry[oldName] !== undefined) {converted[name] = entry[oldName];}
				}
				return converted;
			});
			fs.writeFileSync(path+filename, JSON.stringify(saved));
			fs.unlinkSync(path+simpleFile);
		}
	}
	catch(e) {
		this.log('|warning','Historique Eve non repris : '+(e && e.message ? e.message : e));
	}
	return filename;
};

// -- startEveHistory
// -- Desc : create the history service of an accessory, its file follows the id of the equipment : neither its name, nor another
// --        equipment with the same name, nor the name of the machine change it
// -- Params --
// -- HBAccessory : Homebridge accessory
// -- jeedomServices : services of the accessory, with their characteristics
// -- Return : nothing
JeedomPlatform.prototype.startEveHistory = function(HBAccessory, jeedomServices) {
	const eqLogic = HBAccessory.context.eqLogic;
	const {type:firstType, options, subtype, cmd_id} = eqLogic.loggingService;
	const recorded = []; // what this accessory records
	for (const {controlService, characteristics} of jeedomServices) {
		for (const wanted of characteristics) {
			const found = EVE_CHARACTERISTICS.find((eve) => eve.characteristic.UUID === wanted.UUID && (!eve.service || eve.service.UUID === controlService.UUID));
			if (!found) {continue;}
			if (found.value === 'status' && controlService.UUID !== Service.Lightbulb.UUID) { // outlets, fans... aren't recorded
				const state = controlService.infos && controlService.infos.state;
				if (!(controlService.infos && controlService.infos.scenario) && !(state && ['SWITCH_STATE','CAMERA_RECORD_STATE'].includes(state.generic_type))) {continue;}
			}
			recorded.push({controlService, wanted, value:found.value});
		}
	}
	// several kinds of values (motion + temperature, switch + power...) : only the type custom shows them together
	const isCombined = firstType !== 'custom' && recorded.some(({value}) => !EVE_TYPES[firstType][value]);
	const type = isCombined ? 'custom' : firstType;
	const filename = this.eveFile(HBAccessory, options.path, firstType, isCombined);
	const logging = new FakeGatoHistoryService(type, HBAccessory, {...options, filename});
	logging.subtype = subtype;
	logging.cmd_id = cmd_id;
	// not enumerable : the whole history would also be written in Homebridge's cache
	Object.defineProperty(eqLogic, 'loggingService', {value:logging, enumerable:false, writable:true, configurable:true});
	this.log('|debug',' Ajout service History :'+HBAccessory.displayName+' subtype:'+subtype+' cmd_id:'+cmd_id+' UUID:'+logging.UUID+' fichier:'+filename);
	// starts with the current values, without waiting for a change
	for (const {controlService, wanted} of recorded) {
		if (wanted.UUID === Characteristic.On.UUID && eqLogic.hasAdaptive) {continue;} // its adaptive lighting isn't ready yet
		this.getAccessoryValue(controlService.getCharacteristic(wanted), controlService);
	}
};

// -- getAccessoryValue
// -- Desc : Get the value of an accessory in the jeedom local cache
// -- Params --
// -- characteristic : characteristic to get the value from
// -- service : service in which the characteristic is
// -- info : the Jeedom info that changed, if any
// -- evenOffline : true to get the last known value of an offline equipment (instead of 'no_response')
// -- Return : nothing
JeedomPlatform.prototype.getAccessoryValue = function(characteristic, service, info=null, evenOffline=false) {
	try{
		let customizedValues={};
		if(service.customizedValues) {
			customizedValues=service.customizedValues;
		} else {
			customizedValues={'OPEN':255,'OPENING':254,'STOPPED':253,'CLOSING':252,'CLOSED':0,'SINGLE':0,'DOUBLE':1,'LONG':2};
		}
		
		let returnValue = 0;
		let HRreturnValue;
		const cmdList = this.jeedomClient.getDeviceCmdFromCache(service.eqID);
		let targetValueToTest,currentValueToTest;
		let hsv,mode_PRESENT,mode_AWAY,mode_NIGHT;
		
		// masterSwitch :
		switch (characteristic.UUID) {
			// Switch or Light
			case Characteristic.ConfiguredName.UUID :
				if(service.ConfiguredName != null && service.ConfiguredName != "") {
					returnValue = service.ConfiguredName;
				} else {
					returnValue = undefined;
				}
			break;
			case Characteristic.On.UUID :
				if(service.infos.scenario) {
					const scenario = this.jeedomClient.getScenarioPropertiesFromCache(service.infos.scenario.id);
					switch(scenario.state) {
						case 'stop':
							returnValue = false;
						break;
						case 'in progress':
							returnValue = true;
						break;
					}
					this.addEveEntry(service, {status: toBool(returnValue)?1:0});
					
				} else if(service.modeSwitch){
					for (const cmd of cmdList) {
						if (cmd.generic_type == 'MODE_STATE' && cmd.id == service.cmd_id) {
							if(service.actions[cmd.currentValue] !== undefined) {
								returnValue = true;
							} else {
								returnValue = false;
							}
							
							// returnValue=toBool(cmd.currentValue);
							break;
						} 
					}
				} else {
					for (const cmd of cmdList) {
						if (cmd.generic_type == 'LIGHT_STATE' && cmd.id == service.cmd_id && !service.infos.state_bool && (cmd.subType == 'binary' || cmd.subType == 'numeric')) {
							if(parseInt(cmd.currentValue) == 0) {returnValue=false;}
							else {returnValue=true;}
							
							this.addEveEntry(service, {status: returnValue?1:0});
							if(service.eqLogic.hasAdaptive) {
								if(service.eqLogic.doesLightOnWhenTempColIsChanged) {
									if(returnValue == false) {
										this.findAccessoryByService(service).adaptiveLightingController.disableAdaptiveLighting();
									}
								}
							}
							break;
						} else if (cmd.generic_type == 'LIGHT_STATE_BOOL' && service.infos.state_bool && cmd.id == service.infos.state_bool.id) {
							returnValue=true;
							if((cmd.subType == 'other' || cmd.subType == 'string') && cmd.currentValue.toLowerCase() == 'off') {
								returnValue=false;
							} else if(parseInt(cmd.currentValue) == 0) {
								returnValue=false;
							}

							this.addEveEntry(service, {status: returnValue?1:0});
							if(service.eqLogic.hasAdaptive) {
								if(service.eqLogic.doesLightOnWhenTempColIsChanged) {
									if(returnValue == false) {
										this.findAccessoryByService(service).adaptiveLightingController.disableAdaptiveLighting();
									}
								}
							}
							break;
						} else if ((cmd.generic_type == 'FAN_STATE' || cmd.generic_type == 'FAN_SPEED_STATE') && cmd.id == service.cmd_id) {
							if(parseInt(cmd.currentValue) == 0) {returnValue=false;}
							else {returnValue=true;}
							break;
						} else if (cmd.generic_type == "ENERGY_STATE" && cmd.id == service.cmd_id) {
							returnValue = cmd.currentValue;
							break;
						} else if ((cmd.generic_type == "SWITCH_STATE" || cmd.generic_type == "CAMERA_RECORD_STATE") && cmd.id == service.cmd_id) {
							returnValue = cmd.currentValue;
							this.addEveEntry(service, {status: toBool(returnValue)?1:0});
							break;
						} else if (PushButtonAssociated.indexOf(cmd.generic_type) != -1 && service.actions.Push && cmd.id == service.actions.Push.id) {
							returnValue = false;
							break;
						} else if (cmd.generic_type == "GENERIC_ACTION" && cmd.subType == 'other' && service.actions.Push && cmd.id == service.actions.Push.id) {
							returnValue = false;
							break;
						}
					}
				}
			break;
			case Characteristic.InUse.UUID :
				for (const cmd of cmdList) {
					if ((cmd.generic_type == 'FAUCET_STATE' || cmd.generic_type == 'IRRIG_STATE' || cmd.generic_type == 'VALVE_STATE') && cmd.id == service.cmd_id) {
						returnValue = cmd.currentValue;
						break;
					}
				}
			break;
			case Characteristic.Active.UUID :
				if (service.thermoHC) {
					returnValue = thermoHCActive(service, cmdList) ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE;
					break;
				}
				for (const cmd of cmdList) {
					if ((cmd.generic_type == 'FAUCET_STATE' || cmd.generic_type == 'IRRIG_STATE' || cmd.generic_type == 'VALVE_STATE') && cmd.id == service.cmd_id) {
						returnValue = cmd.currentValue;
						break;
					}
				}
			break;
			case Characteristic.ValveType.UUID :
				returnValue = service.ValveType;
			break;
			case Characteristic.LockPhysicalControls.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'THERMOSTAT_LOCK' && cmd.id == service.infos.lock.id) {
						returnValue = cmd.currentValue;
						break;
					}
				}
			break;
			// Generics
			case Characteristic.TimesOpened.UUID :
				this.log('info','Demande du nombre d\'ouverture de la porte',service.eqLogic.numberOpened);
				returnValue = service.eqLogic.numberOpened;
			break;
			case Characteristic.ResetTotal.UUID :
				returnValue = service.eqLogic.resetTotal || 0;
			break;
			case Characteristic.Char118.UUID : // seconds open
			case Characteristic.Char119.UUID : // seconds closed
				for (const cmd of cmdList) {
					if ((cmd.generic_type == 'OPENING' || cmd.generic_type == 'OPENING_WINDOW') && cmd.id == service.cmd_id) {
						const isOpen = parseInt(service.invertBinary)==0 ? !toBool(cmd.currentValue) : toBool(cmd.currentValue);
						const times = this.countDoorTime(service, isOpen);
						returnValue = Math.round(characteristic.UUID === Characteristic.Char118.UUID ? times.open : times.closed);
						break;
					}
				}
			break;
			case Characteristic.LastActivation.UUID :
				returnValue = this.lastActivation(service);
				this.log('info','Demande de la dernière activation',returnValue);
			break;
			case Characteristic.ServiceLabelIndex.UUID :
				returnValue = service.ServiceLabelIndex || 1;
			break;
			case Characteristic.ServiceLabelNamespace.UUID :
				returnValue = Characteristic.ServiceLabelNamespace.ARABIC_NUMERALS;
			break;
			case Characteristic.AirQuality.UUID :
				for (const cmd of cmdList) {
					if ((cmd.generic_type == 'AIRQUALITY_INDEX' || cmd.generic_type == 'CO2' || cmd.generic_type == 'AIRQUALITY_CUSTOM' || cmd.generic_type == 'AIRQUALITY_PM25') && cmd.id == service.cmd_id) {
						returnValue = (cmd.generic_type == 'AIRQUALITY_PM25') ? parseFloat(cmd.currentValue) : parseInt(cmd.currentValue);
						if(Array.isArray(service.levelNum)) {
							if(returnValue >= 0 && returnValue <= service.levelNum[Characteristic.AirQuality.EXCELLENT]) {
								returnValue = Characteristic.AirQuality.EXCELLENT;
							} else if(returnValue > service.levelNum[Characteristic.AirQuality.EXCELLENT] && returnValue <= service.levelNum[Characteristic.AirQuality.GOOD]) {
								returnValue = Characteristic.AirQuality.GOOD;
							} else if(returnValue > service.levelNum[Characteristic.AirQuality.GOOD] && returnValue <= service.levelNum[Characteristic.AirQuality.FAIR]) {
								returnValue = Characteristic.AirQuality.FAIR;
							} else if(returnValue > service.levelNum[Characteristic.AirQuality.FAIR] && returnValue <= service.levelNum[Characteristic.AirQuality.INFERIOR]) {
								returnValue = Characteristic.AirQuality.INFERIOR;
							} else if(returnValue > service.levelNum[Characteristic.AirQuality.INFERIOR] && returnValue <= service.levelNum[Characteristic.AirQuality.POOR]) {
								returnValue = Characteristic.AirQuality.POOR;
							} else {
								returnValue = Characteristic.AirQuality.UNKNOWN;
							}
						} else {
							returnValue = Characteristic.AirQuality.UNKNOWN;
						}
						break;
					}
				}
			break;
			case Characteristic.NoiseQuality.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'NOISE' && cmd.id == service.cmd_id) {
						returnValue = parseInt(cmd.currentValue);
						if(Array.isArray(service.levelNum)) {
							if(returnValue >= 0 && returnValue <= service.levelNum[Characteristic.NoiseQuality.SILENT]) {
								returnValue = Characteristic.NoiseQuality.SILENT;
							} else if(returnValue > service.levelNum[Characteristic.NoiseQuality.SILENT] && returnValue <= service.levelNum[Characteristic.NoiseQuality.CALM]) {
								returnValue = Characteristic.NoiseQuality.CALM;
							} else if(returnValue > service.levelNum[Characteristic.NoiseQuality.CALM] && returnValue <= service.levelNum[Characteristic.NoiseQuality.LIGHTLYNOISY]) {
								returnValue = Characteristic.NoiseQuality.LIGHTLYNOISY;
							} else if(returnValue > service.levelNum[Characteristic.NoiseQuality.LIGHTLYNOISY] && returnValue <= service.levelNum[Characteristic.NoiseQuality.NOISY]) {
								returnValue = Characteristic.NoiseQuality.NOISY;
							} else if(returnValue > service.levelNum[Characteristic.NoiseQuality.NOISY] && returnValue <= service.levelNum[Characteristic.NoiseQuality.TOONOISY]) {
								returnValue = Characteristic.NoiseQuality.TOONOISY;
							} else {
								returnValue = Characteristic.NoiseQuality.UNKNOWN;
							}
						} else {
							returnValue = Characteristic.NoiseQuality.UNKNOWN;
						}
						break;
					}
				}
			break;
			case Characteristic.AQI.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'AIRQUALITY_INDEX' && cmd.id == service.cmd_id) {
						returnValue = parseInt(cmd.currentValue);
						break;
					}
				}
			break;
			case Characteristic.PPM.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'CO2' && cmd.id == service.cmd_id) {
						returnValue = parseInt(cmd.currentValue);
						this.addEveEntry(service, {ppm: returnValue});
						break;
					}
				}
			break;	
			case Characteristic.VOCDensity.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'AIRQUALITY_CUSTOM' && cmd.id == service.cmd_id) {
						returnValue = parseInt(cmd.currentValue);
						if(service.infos.Index && service.infos.Index.unite && service.infos.Index.unite.toLowerCase() == 'ppb') { // unit should be µg/m3 if it's ppb, multiply it by 4.57
							returnValue = parseInt(returnValue*4.57);
						}
						this.addEveEntry(service, {voc: returnValue});
						break;
					}
				}
			break;
			case Characteristic.CarbonDioxideLevel.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'CO2' && cmd.id == service.cmd_id) {
						returnValue = parseInt(cmd.currentValue);
						break;
					}
				}
			break;	
			case Characteristic.CarbonDioxideDetected.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'CO2' && cmd.id == service.cmd_id) {
						if(parseInt(cmd.currentValue)>=1400) {
							returnValue = Characteristic.CarbonDioxideDetected.CO2_LEVELS_ABNORMAL;
						} else {
							returnValue = Characteristic.CarbonDioxideDetected.CO2_LEVELS_NORMAL;
						}
						break;
					}
				}
			break;
			case Characteristic.CarbonMonoxideDetected.UUID :
				for (const cmd of cmdList) {
					if (service.infos.COalarm && cmd.generic_type == 'CO_ALARM' && cmd.id == service.infos.COalarm.id) {
						returnValue = toBool(cmd.currentValue) ? Characteristic.CarbonMonoxideDetected.CO_LEVELS_ABNORMAL : Characteristic.CarbonMonoxideDetected.CO_LEVELS_NORMAL;
						break;
					} else if (!service.infos.COalarm && service.infos.CO && cmd.generic_type == 'CO' && cmd.id == service.infos.CO.id) {
						const ppm = parseFloat(cmd.currentValue);
						returnValue = (!isNaN(ppm) && ppm >= CO_ALARM_THRESHOLD_PPM) ? Characteristic.CarbonMonoxideDetected.CO_LEVELS_ABNORMAL : Characteristic.CarbonMonoxideDetected.CO_LEVELS_NORMAL;
						break;
					}
				}
			break;
			case Characteristic.CarbonMonoxideLevel.UUID :
				for (const cmd of cmdList) {
					if (service.infos.CO && cmd.generic_type == 'CO' && cmd.id == service.infos.CO.id) {
						returnValue = parseFloat(cmd.currentValue);
						if (isNaN(returnValue)) {returnValue = 0;}
						break;
					}
				}
			break;
			case Characteristic.NoiseLevel.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'NOISE' && cmd.id == service.cmd_id) {
						returnValue = parseInt(cmd.currentValue);
						break;
					}
				}
			break;	
			case Characteristic.AQExtraCharacteristic.UUID :
				returnValue = '';
			break;	
			case Characteristic.PM2_5Density.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'AIRQUALITY_PM25' && service.infos.PM25 && cmd.id == service.infos.PM25.id) { // service.cmd_id est l'indice AQI
						returnValue = parseFloat(cmd.currentValue);
						if (isNaN(returnValue)) {returnValue = undefined;}
						break;
					}
				}
			break;			
			case Characteristic.ContactSensorState.UUID :
				for (const cmd of cmdList) {
					if ((cmd.generic_type == 'OPENING' || cmd.generic_type == 'OPENING_WINDOW') && cmd.id == service.cmd_id) {
						returnValue = parseInt(service.invertBinary)==0 ? toBool(cmd.currentValue) : !toBool(cmd.currentValue); // invertBinary ?
						if(returnValue === false) {
							returnValue = Characteristic.ContactSensorState.CONTACT_NOT_DETECTED;
						} else {
							returnValue = Characteristic.ContactSensorState.CONTACT_DETECTED;
						}
						this.addEveEntry(service, {contact: returnValue});
						
						break;
					}
				}
			break;
			case Characteristic.CurrentAmbientLightLevel.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'BRIGHTNESS' && cmd.id == service.cmd_id) {
						returnValue = cmd.currentValue;
						this.addEveEntry(service, {lux: returnValue});
						break;
					}
				}
			break;
			case Characteristic.CurrentTemperature.UUID :
				for (const cmd of cmdList) {
					if ((cmd.generic_type == 'TEMPERATURE' && cmd.id == service.cmd_id) || 
						(cmd.generic_type == 'THERMOSTAT_TEMPERATURE' && cmd.id == service.infos.temperature.id) ||
						(cmd.generic_type == 'THERMOSTAT_HC_TEMPERATURE' && cmd.id == service.infos.temperature.id) ||
						(cmd.generic_type == 'WEATHER_TEMPERATURE' && cmd.id == service.infos.temperature.id)) {
						
						returnValue = cmd.currentValue;
						if (cmd.generic_type != 'THERMOSTAT_HC_TEMPERATURE') {this.addEveEntry(service, {temp: returnValue});}
						break;
					}
				}
			break;
			case Characteristic.TemperatureDisplayUnits.UUID :
				returnValue = Characteristic.TemperatureDisplayUnits.CELSIUS;
			break;
			case Characteristic.ValvePosition.UUID : { // Jeedom doesn't know it : 100% while heating or cooling, its average in the history is the share of the time spent at it
				const state = this.getAccessoryValue({UUID:Characteristic.CurrentHeatingCoolingState.UUID}, service);
				returnValue = state === Characteristic.CurrentHeatingCoolingState.HEAT || state === Characteristic.CurrentHeatingCoolingState.COOL ? 100 : 0;
				this.addEveEntry(service, {valvePosition: returnValue});
			}
			break;
			case Characteristic.CurrentRelativeHumidity.UUID :
				for (const cmd of cmdList) {
					if ((cmd.generic_type == 'HUMIDITY' && cmd.id == service.cmd_id) ||
						(cmd.generic_type == 'WEATHER_HUMIDITY' && cmd.id == service.infos.humidity.id)) {
						
						returnValue = cmd.currentValue;
						this.addEveEntry(service, {humidity: returnValue});
						break;
					}
				}
			break;			
			case Characteristic.AirPressure.UUID :
				for (const cmd of cmdList) {
					if ((cmd.generic_type == 'PRESSURE' && cmd.id == service.cmd_id) ||
						(cmd.generic_type == 'WEATHER_PRESSURE' && cmd.id == service.infos.pressure.id)) {
						
						returnValue = cmd.currentValue;
						this.addEveEntry(service, {pressure: returnValue});
						break;
					}
				}
			break;			
			case Characteristic.WindSpeed.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'WEATHER_WIND_SPEED' && cmd.id == service.infos.wind_speed.id) {
						returnValue = cmd.currentValue;
						break;
					}
				}
			break;		
			case Characteristic.WindDirection.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'WEATHER_WIND_DIRECTION' && cmd.id == service.infos.wind_direction.id) {
						returnValue = cmd.currentValue;
						if(!isNaN(returnValue)) { // if numeric
							const key=parseInt((returnValue/22.5)+0.5) % 16;
							const arr=["N","NNE","NE","ENE","E","ESE","SE","SSE","S","SSO","SO","OSO","O","ONO","NO","NNO"];
							returnValue=arr[key];
						}
						break;
					}
				}
			break;	
			case Characteristic.WeatherCondition.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'WEATHER_CONDITION' && cmd.id == service.infos.condition.id) {
						returnValue = cmd.currentValue;
						break;
					}
				}
			break;	
			case Characteristic.Rain.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'WEATHER_RAIN' && cmd.id == service.infos.rain.id) {
						returnValue = cmd.currentValue;
						break;
					}
				}
			break;	
			case Characteristic.Snow.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'WEATHER_SNOW' && cmd.id == service.infos.snow.id) {
						returnValue = cmd.currentValue;
						break;
					}
				}
			break;	
			case Characteristic.MinimumTemperature.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'WEATHER_TEMPERATURE_MIN' && cmd.id == service.infos.temperature_min.id) {
						returnValue = cmd.currentValue;
						break;
					}
				}
			break;	
			case Characteristic.LeakDetected.UUID :
				for (const cmd of cmdList) {
					if ((cmd.generic_type == 'FLOOD' || cmd.generic_type == 'WATER_LEAK') && cmd.id == service.cmd_id) {
						// returnValue = parseInt(service.invertBinary)==0 ? toBool(cmd.currentValue) : !toBool(cmd.currentValue); // invertBinary ? // no need to invert
						returnValue = toBool(cmd.currentValue);
						if(returnValue === false) {
							returnValue = Characteristic.LeakDetected.LEAK_NOT_DETECTED;
						} else {
							returnValue = Characteristic.LeakDetected.LEAK_DETECTED;
						}	
						break;
					}
				}
			break;
			case Characteristic.MotionDetected.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'PRESENCE' && cmd.id == service.cmd_id) {
						// returnValue = parseInt(service.invertBinary)==0 ? !toBool(cmd.currentValue) : toBool(cmd.currentValue); // invertBinary ? 
						returnValue = toBool(cmd.currentValue);
						this.addEveEntry(service, {motion: returnValue?1:0});
						break;
					}
				}
			break;		
			case Characteristic.OccupancyDetected.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'OCCUPANCY' && cmd.id == service.cmd_id) {
						// returnValue = parseInt(service.invertBinary)==0 ? !toBool(cmd.currentValue) : toBool(cmd.currentValue); // invertBinary ? 
						returnValue = toBool(cmd.currentValue);
						if(returnValue === false) {
							returnValue = Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED;
						} else {
							returnValue = Characteristic.OccupancyDetected.OCCUPANCY_DETECTED;
						}
						break;
					}
				}
			break;				
			case Characteristic.SmokeDetected.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'SMOKE' && cmd.id == service.cmd_id) {
						// returnValue = parseInt(service.invertBinary)==0 ? toBool(cmd.currentValue) : !toBool(cmd.currentValue); // invertBinary ? // no need to invert
						returnValue = toBool(cmd.currentValue);
						if(returnValue === false) {
							returnValue = Characteristic.SmokeDetected.SMOKE_NOT_DETECTED;
						} else {
							returnValue = Characteristic.SmokeDetected.SMOKE_DETECTED;	
						}					
						break;
					}
				}
			break;
			case Characteristic.UVIndex.UUID :
				for (const cmd of cmdList) {
					if ((cmd.generic_type == 'UV' && cmd.id == service.cmd_id) ||
						(cmd.generic_type == 'WEATHER_UVINDEX' && cmd.id == service.infos.UVIndex.id)) {
						returnValue = cmd.currentValue;
						break;
					}
				}
			break;		
			case Characteristic.Visibility.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'WEATHER_VISIBILITY' && cmd.id == service.infos.visibility.id) {
						returnValue = cmd.currentValue;
						break;
					}
				}
			break;		
			case Characteristic.RotationSpeed.UUID :
				returnValue = 0;
				for (const cmd of cmdList) {
					if ((cmd.generic_type == 'FAN_STATE' || cmd.generic_type == 'FAN_SPEED_STATE') && cmd.subType != 'binary' && cmd.id == service.cmd_id) {
						const maxJeedom = parseInt(service.maxPower) || 100;
						returnValue = parseInt(cmd.currentValue);
						if(maxJeedom) {
							returnValue = Math.round((returnValue / maxJeedom)*100);
						}
						if (DEV_DEBUG) {this.log('debug','---------update Power(refresh):',returnValue,'% soit',cmd.currentValue,' / ',maxJeedom);}
						// this.log('debug','------------PowerVentilo jeedom :',cmd.currentValue,'soit en homekit :',returnValue);
						break;
					}
				}
			break;	
			case Characteristic.RemainingDuration.UUID :
				returnValue = 0;
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'VALVE_REMAINING_DURATION') {
						returnValue = cmd.currentValue;
						break;
					}
				}
			break;
			case Characteristic.SetDuration.UUID : {
				// an action has no value in Jeedom : the one of its linked info, else the duration already in HomeKit
				const linkedId = service.actions.setDuration && service.actions.setDuration.value;
				const linked = linkedId && cmdList.find((cmd) => cmd.type == 'info' && cmd.id == linkedId);
				returnValue = linked ? linked.currentValue : service.getCharacteristic(Characteristic.SetDuration).value;
			break;}
			// Generic_info
			case Characteristic.GenericFLOAT.UUID :
			case Characteristic.GenericINT.UUID :
			case Characteristic.GenericBOOL.UUID :
				for (const cmd of cmdList) {
					if (GenericAssociated.indexOf(cmd.generic_type) != -1 && cmd.id == service.cmd_id) {
						returnValue = cmd.currentValue;
						break;
					}
				}
			break;
			case Characteristic.GenericSTRING.UUID : {
				const maxSize = 64;
				for (const cmd of cmdList) {
					if (GenericAssociated.indexOf(cmd.generic_type) != -1 && cmd.id == service.cmd_id) {
						returnValue = cmd.currentValue.toString().substring(0,maxSize);
						break;
					}
				}
			break;}
			// Lights
			case Characteristic.Hue.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'LIGHT_COLOR' && service.infos.color && cmd.id == service.infos.color.id) {
						returnValue = cmd.currentValue;
						break;
					}
				}
				if(typeof returnValue == "string") {
					hsv = this.updateHomeKitColorFromJeedom(returnValue, service);
					returnValue = Math.round(hsv.h);
				} else {
					returnValue = undefined;
				}
			break;
			case Characteristic.Saturation.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'LIGHT_COLOR' && service.infos.color && cmd.id == service.infos.color.id) {
						returnValue = cmd.currentValue;
						break;
					}
				}
				if(typeof returnValue == "string") {
					hsv = this.updateHomeKitColorFromJeedom(returnValue, service);
					returnValue = Math.round(hsv.s);
				} else {
					returnValue = undefined;
				}
			break;
			case Characteristic.ColorTemperature.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'LIGHT_COLOR_TEMP' && service.infos.color_temp && cmd.id == service.infos.color_temp.id) {
						const colorTemp = parseFloat(cmd.currentValue);
						if(isNaN(colorTemp) || colorTemp <= 0) {
							returnValue = undefined; // pas de valeur exploitable (vide ou 0, ex : ampoule en mode couleur) : 1000000/0 donnerait NaN
						} else if(service.colorTempType=="kelvin") {
							returnValue = parseInt(1000000/colorTemp);
						} else {
							returnValue = colorTemp;
						}
						break;
					}
				}
			break;
			case Characteristic.Brightness.UUID :
				returnValue = 0;
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'LIGHT_STATE' && cmd.subType != 'binary' && cmd.id == service.cmd_id) {
						const maxJeedom = parseInt(service.maxBright) || 100;
						returnValue = parseInt(cmd.currentValue);
						if(maxJeedom != 0) {
							returnValue = Math.round((returnValue / maxJeedom)*100);
						}
						if (DEV_DEBUG) {this.log('debug','---------update Bright(refresh):',returnValue,'% soit',cmd.currentValue,' / ',maxJeedom);}
						// this.log('debug','------------Brightness jeedom :',cmd.currentValue,'soit en homekit :',returnValue);
						break;
					} else if (cmd.generic_type == 'LIGHT_BRIGHTNESS' && cmd.id == service.infos.brightness.id) {
						const maxJeedom = parseInt(service.maxBright) || 100;
						returnValue = parseInt(cmd.currentValue);
						if(maxJeedom != 0) {
							returnValue = Math.round((returnValue / maxJeedom)*100);
						}
						if (DEV_DEBUG) {this.log('debug','---------update Bright(refresh):',returnValue,'% soit',cmd.currentValue,' / ',maxJeedom);}
						// this.log('debug','------------Brightness jeedom :',cmd.currentValue,'soit en homekit :',returnValue);
						break;
					}
				}
			break;			
			// Alarm
			case Characteristic.SecuritySystemTargetState.UUID :
				/* if(info) {
					cmdList = [info];
				} */
				if(DEV_DEBUG) { 
					console.log('cmdList Target',JSON.stringify(info),JSON.stringify(cmdList)); 
				}
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'SIREN_STATE') {
						if (DEV_DEBUG) {this.log('debug',"Siren_state T=",cmd.currentValue);}
						returnValue = Characteristic.SecuritySystemTargetState.DISARM;
						break;
					}
					if(!service.hasAlarmModes) {
						if (cmd.generic_type == 'ALARM_ENABLE_STATE' && cmd.currentValue == 1) {
							if (DEV_DEBUG) {this.log('debug',"Alarm_enable_state T=",cmd.currentValue,"NO MODES");}
							returnValue = Characteristic.SecuritySystemTargetState.AWAY_ARM;
							break;
						} else if (cmd.generic_type == 'ALARM_ENABLE_STATE' && cmd.currentValue == 0) {
							if (DEV_DEBUG) {this.log('debug',"Alarm_enable_state T=",cmd.currentValue,"NO MODES");}
							returnValue = Characteristic.SecuritySystemTargetState.DISARM;
							break;
						}
					} else {
						if (cmd.generic_type == 'ALARM_ENABLE_STATE' && cmd.currentValue == 0) {
							if (DEV_DEBUG) {this.log('debug',"Alarm_enable_state T=",cmd.currentValue);}
							returnValue = Characteristic.SecuritySystemTargetState.DISARM;
							break;
						}
						if (cmd.generic_type == 'ALARM_ENABLE_STATE' && cmd.currentValue == 1) {
							// if there is mode and alarm is enabled, will continue the search for mode instead !
							if (DEV_DEBUG) {this.log('debug',"Alarm_enable_state T=",cmd.currentValue,'return undefined');}
							returnValue = undefined;
							continue;
						}
						if (cmd.generic_type == 'ALARM_MODE') {
							if (DEV_DEBUG) {this.log('debug',"alarm_mode T=",cmd.currentValue);}
							
							if(service.alarm.present && service.alarm.present.mode_label != undefined) {
								mode_PRESENT=service.alarm.present.mode_label?.toLowerCase();
							}
							if(service.alarm.away && service.alarm.away.mode_label != undefined) {
								mode_AWAY=service.alarm.away.mode_label?.toLowerCase();
							}
							if(service.alarm.night && service.alarm.night.mode_label != undefined) {
								mode_NIGHT=service.alarm.night.mode_label?.toLowerCase();
							}
							switch (cmd.currentValue?.toLowerCase()) {
								case undefined:
									if (DEV_DEBUG) {this.log('debug',"renvoie absent T via undefined",Characteristic.SecuritySystemTargetState.AWAY_ARM);}
									returnValue = Characteristic.SecuritySystemTargetState.AWAY_ARM;
								break;
								default: // back compatibility
									if (DEV_DEBUG) {this.log('debug',"renvoie absent T via default",Characteristic.SecuritySystemTargetState.AWAY_ARM);}
									returnValue = Characteristic.SecuritySystemTargetState.AWAY_ARM;
								break;							
								case mode_PRESENT:
									if (DEV_DEBUG) {this.log('debug',"renvoie present T",Characteristic.SecuritySystemTargetState.STAY_ARM);}
									returnValue = Characteristic.SecuritySystemTargetState.STAY_ARM;
								break;
								case mode_AWAY:
									if (DEV_DEBUG) {this.log('debug',"renvoie absent T",Characteristic.SecuritySystemTargetState.AWAY_ARM);}
									returnValue = Characteristic.SecuritySystemTargetState.AWAY_ARM;
								break;
								case mode_NIGHT:
									if (DEV_DEBUG) {this.log('debug',"renvoie nuit T",Characteristic.SecuritySystemTargetState.NIGHT_ARM);}
									returnValue = Characteristic.SecuritySystemTargetState.NIGHT_ARM;
								break;
							}
							break;
						}
					}
				}
			break;
			case Characteristic.SecuritySystemCurrentState.UUID :
				/* if(info) {
					cmdList = [info];
				} */
				if(DEV_DEBUG) { 
					console.log('cmdList Current',cmdList);
					console.log('info Current',info); 
				}
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'SIREN_STATE') {
						if (cmd.currentValue == 1) {
							if (DEV_DEBUG) {this.log('debug',"Siren_State C=",cmd.currentValue);}
							returnValue = Characteristic.SecuritySystemCurrentState.ALARM_TRIGGERED;
							break;
						} else if (cmd.currentValue == 0) {
							if (DEV_DEBUG) {this.log('debug',"Siren_state C=",cmd.currentValue);}
							returnValue = Characteristic.SecuritySystemCurrentState.DISARMED;
							break;
						} else {
							if (DEV_DEBUG) {this.log('debug',"Siren_state C IMPOSSIBLE =",cmd.currentValue);}
							returnValue = Characteristic.SecuritySystemCurrentState.DISARMED;
							break;
						}
					}
					if (cmd.generic_type == 'ALARM_STATE') {
						if(cmd.currentValue == 1) {
							if (DEV_DEBUG) {this.log('debug',"Alarm_State C=",cmd.currentValue);}
							returnValue = Characteristic.SecuritySystemCurrentState.ALARM_TRIGGERED;
							break;
						} else { continue; }
					}
					if (!service.hasAlarmModes) {
						if (cmd.generic_type == 'ALARM_ENABLE_STATE' && cmd.currentValue == 1) {
							if (DEV_DEBUG) {this.log('debug',"Alarm_enable_state C=",cmd.currentValue,"NO MODES");}
							returnValue = Characteristic.SecuritySystemCurrentState.AWAY_ARM;
							break;
						} else if (cmd.generic_type == 'ALARM_ENABLE_STATE' && cmd.currentValue == 0) {
							if (DEV_DEBUG) {this.log('debug',"Alarm_enable_state C=",cmd.currentValue,"NO MODES");}
							returnValue = Characteristic.SecuritySystemCurrentState.DISARMED;
							break;
						}
					} else {
						if (cmd.generic_type == 'ALARM_ENABLE_STATE' && cmd.currentValue == 0) {
							if (DEV_DEBUG) {this.log('debug',"Alarm_enable_state C=",cmd.currentValue);}
							returnValue = Characteristic.SecuritySystemCurrentState.DISARMED;
							break;
						}
						if (cmd.generic_type == 'ALARM_ENABLE_STATE' && cmd.currentValue == 1) {
								// if there is mode and alarm is enabled, will continue the search for mode instead !
								if (DEV_DEBUG) {this.log('debug',"Alarm_enable_state C=",cmd.currentValue,'return undefined');}
								returnValue = undefined;
								if(info && info.generic_type == 'ALARM_ENABLE_STATE') {
									if (DEV_DEBUG) {this.log('debug',"And break");}
									break;
								} else {
									if (DEV_DEBUG) {this.log('debug',"And continue");}
									continue;
								}
						}
						if (cmd.generic_type == 'ALARM_MODE') {
							if (DEV_DEBUG) {this.log('debug',"alarm_mode C=",cmd.currentValue?.toLowerCase());}
							
							if(service.alarm.present && service.alarm.present.mode_label != undefined) {
								mode_PRESENT=service.alarm.present.mode_label?.toLowerCase();
							}
							if(service.alarm.away && service.alarm.away.mode_label != undefined) {
								mode_AWAY=service.alarm.away.mode_label?.toLowerCase();
							}
							if(service.alarm.night && service.alarm.night.mode_label != undefined) {
								mode_NIGHT=service.alarm.night.mode_label?.toLowerCase();
							}
							switch (cmd.currentValue?.toLowerCase()) {
								case undefined:
									if (DEV_DEBUG) {this.log('debug',"renvoie absent C via undefined",Characteristic.SecuritySystemCurrentState.AWAY_ARM);}
									returnValue = Characteristic.SecuritySystemCurrentState.AWAY_ARM;
								break;
								default: // back compatibility
									if (DEV_DEBUG) {this.log('debug',"renvoie absent C via default",Characteristic.SecuritySystemCurrentState.AWAY_ARM);}
									returnValue = Characteristic.SecuritySystemCurrentState.AWAY_ARM;
								break;							
								case mode_PRESENT:
									if (DEV_DEBUG) {this.log('debug',"renvoie present C",Characteristic.SecuritySystemCurrentState.STAY_ARM);}
									returnValue = Characteristic.SecuritySystemCurrentState.STAY_ARM;
								break;
								case mode_AWAY:
									if (DEV_DEBUG) {this.log('debug',"renvoie absent C",Characteristic.SecuritySystemCurrentState.AWAY_ARM);}
									returnValue = Characteristic.SecuritySystemCurrentState.AWAY_ARM;
								break;
								case mode_NIGHT:
									if (DEV_DEBUG) {this.log('debug',"renvoie nuit C",Characteristic.SecuritySystemCurrentState.NIGHT_ARM);}
									returnValue = Characteristic.SecuritySystemCurrentState.NIGHT_ARM;
								break;
							}
							break;
						}
					}
				}
			break;
			// Thermostats
			case Characteristic.CurrentHeatingCoolingState.UUID : {
				// from Info/Thermostat Etat (nom) if any (heating / cooling / else off), else Info/Thermostat Etat (binary) + the mode, else the mode alone
				const C = Characteristic.CurrentHeatingCoolingState;
				const find = (info) => (info ? cmdList.find((cmd) => cmd.id == info.id) : null);
				const stateName = find(service.infos.state_name);
				if (stateName) {
					const name = normalizeModeName(stateName.currentValue === undefined || stateName.currentValue === null ? '' : stateName.currentValue);
					this.log('debug','----Current State Thermo :',name);
					if (THERMO_HEATING_NAMES.includes(name)) {returnValue = C.HEAT;}
					else if (THERMO_COOLING_NAMES.includes(name)) {returnValue = C.COOL;}
					else {returnValue = C.OFF;}
					break;
				}
				const state = find(service.infos.state);
				const modeCmd = find(service.infos.mode);
				let mode = null;
				if (modeCmd && isEmptyMode(modeCmd.currentValue)) { // empty value before the new mode : from the mode shown
					const target = service.getCharacteristic(Characteristic.TargetHeatingCoolingState).value;
					if (target == Characteristic.TargetHeatingCoolingState.OFF) {mode = 'off';}
					else if (target == Characteristic.TargetHeatingCoolingState.HEAT) {mode = 'heat';}
					else if (target == Characteristic.TargetHeatingCoolingState.COOL) {mode = 'cool';}
				} else if (modeCmd) {
					mode = thermoModeOf(modeCmd.currentValue, service.thermo);
				}
				if (state) {
					const on = state.currentValue == 1 || state.currentValue === true || String(state.currentValue).toLowerCase() === 'true';
					this.log('debug','----Current State Thermo (binaire) :',state.currentValue,'mode :',mode || 'auto');
					if (!on || mode == 'off') {returnValue = C.OFF;}
					else if (mode == 'cool' || (mode != 'heat' && service.thermo && service.thermo.clim && !service.thermo.chauf)) {returnValue = C.COOL;}
					else {returnValue = C.HEAT;}
				} else if (modeCmd) {
					this.log('debug','----Current State Thermo (mode) :',mode || 'auto');
					if (mode == 'heat') {returnValue = C.HEAT;}
					else if (mode == 'cool') {returnValue = C.COOL;}
					else {returnValue = C.OFF;}
				} else {
					returnValue = C.OFF;
				}
			}
			break;
			case Characteristic.CurrentHeaterCoolerState.UUID : {
				// INACTIVE when off; else from Info/Thermostat HC Etat (nom) if any (heating / cooling / idle), else from the target mode
				const C = Characteristic.CurrentHeaterCoolerState;
				if (!thermoHCActive(service, cmdList)) {
					returnValue = C.INACTIVE;
					break;
				}
				returnValue = C.IDLE;
				const stateName = service.infos.state_name ? cmdList.find((cmd) => cmd.id == service.infos.state_name.id) : null;
				if (stateName) {
					const name = normalizeModeName(stateName.currentValue === undefined || stateName.currentValue === null ? '' : stateName.currentValue);
					this.log('debug','----Current State Thermo HC :',name);
					if (THERMO_HEATING_NAMES.includes(name)) {returnValue = C.HEATING;}
					else if (THERMO_COOLING_NAMES.includes(name)) {returnValue = C.COOLING;}
				} else {
					const modeCmd = service.infos.mode ? cmdList.find((cmd) => cmd.id == service.infos.mode.id) : null;
					if (modeCmd && isEmptyMode(modeCmd.currentValue)) { // empty value before the new mode : from the last target
						const last = hcLastTarget(service);
						if (last == Characteristic.TargetHeaterCoolerState.HEAT) {returnValue = C.HEATING;}
						else if (last == Characteristic.TargetHeaterCoolerState.COOL) {returnValue = C.COOLING;}
					} else {
						const mode = modeCmd ? thermoModeOf(modeCmd.currentValue, service.thermoHC) : null;
						if (mode == 'heat') {returnValue = C.HEATING;}
						else if (mode == 'cool') {returnValue = C.COOLING;}
					}
				}
			}
			break;
			case Characteristic.TargetHeatingCoolingState.UUID :
				returnValue = Characteristic.TargetHeatingCoolingState.AUTO;
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'THERMOSTAT_MODE') {
						if (isEmptyMode(cmd.currentValue)) { // a virtual sends an empty value before the new mode : keep the one shown
							returnValue = service.getCharacteristic(Characteristic.TargetHeatingCoolingState).value;
							this.log('debug','TargetThermo : (vide) -> inchangé');
							break;
						}
						const mode = thermoModeOf(cmd.currentValue, service.thermo);
						this.log('debug','TargetThermo :',cmd.currentValue,'->',mode || 'auto');
						if ((!mode || mode == 'auto') && service.thermo && service.thermo.hideAuto) { // Auto hidden in Apple Home : keep the mode shown
							returnValue = service.getCharacteristic(Characteristic.TargetHeatingCoolingState).value;
						} else if (mode == 'off') {
							returnValue = Characteristic.TargetHeatingCoolingState.OFF;
						} else if (mode == 'cool') {
							returnValue = Characteristic.TargetHeatingCoolingState.COOL;
						} else if (mode == 'heat') {
							returnValue = Characteristic.TargetHeatingCoolingState.HEAT;
						}
						break;
					}
				}
			break;
			case Characteristic.TargetHeaterCoolerState.UUID :
				returnValue = Characteristic.TargetHeaterCoolerState.AUTO;
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'THERMOSTAT_HC_MODE') {
						if (isEmptyMode(cmd.currentValue)) { // a virtual sends an empty value before the new mode : keep the last one
							returnValue = hcLastTarget(service);
							this.log('debug','TargetThermo : (vide) -> inchangé');
							break;
						}
						const mode = thermoModeOf(cmd.currentValue, service.thermoHC);
						this.log('debug','TargetThermo :',cmd.currentValue,'->',mode || 'auto');
						if ((!mode || mode == 'auto') && service.thermoHC && service.thermoHC.hideAuto) { // Auto hidden in Apple Home : keep the last mode
							returnValue = hcLastTarget(service);
						} else if (mode == 'off') {
							// off is shown by Active : keep the last target mode (HC_TARGET_OFF isn't a valid target, it became COOL)
							returnValue = hcLastTarget(service);
						} else if (mode == 'cool') {
							returnValue = Characteristic.TargetHeaterCoolerState.COOL;
						} else if (mode == 'heat') {
							returnValue = Characteristic.TargetHeaterCoolerState.HEAT;
						}
						if (mode != 'off') {service.hcLastTarget = returnValue;}
						break;
					}
				}
			break;
			case Characteristic.TargetTemperature.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'THERMOSTAT_SETPOINT') {
						returnValue = cmd.currentValue;
						this.addEveEntry(service, {setTemp: returnValue});
						break;
					}
				}
			break;	
			case Characteristic.CoolingThresholdTemperature.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'THERMOSTAT_HC_SETPOINT_C') {
						returnValue = cmd.currentValue;
						break;
					}
				}
			break;	
			case Characteristic.HeatingThresholdTemperature.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'THERMOSTAT_HC_SETPOINT_H') {
						returnValue = cmd.currentValue;
						break;
					}
				}
			break;	
			// GarageDoor
			case Characteristic.TargetDoorState.UUID :
				HRreturnValue="CLOSEDDef";
				returnValue=Characteristic.TargetDoorState.CLOSED; // if don't know -> CLOSED
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'GARAGE_STATE' || 
						cmd.generic_type == 'BARRIER_STATE') {
						targetValueToTest=cmd.currentValue.toString();
						switch(targetValueToTest) {
								case customizedValues.OPEN.toString() :
									returnValue=Characteristic.TargetDoorState.OPEN; // 0
									HRreturnValue="OPEN";	
								break;
								case customizedValues.CLOSED.toString() :
									returnValue=Characteristic.TargetDoorState.CLOSED; // 1
									HRreturnValue="CLOSED";
								break;
								case customizedValues.OPENING.toString() :
									returnValue=Characteristic.TargetDoorState.OPEN; // 0
									HRreturnValue="OPEN";
								break;
								case customizedValues.CLOSING.toString() :
									returnValue=Characteristic.TargetDoorState.CLOSED; // 1
									HRreturnValue="CLOSED";
								break;
								case customizedValues.STOPPED.toString() :
									returnValue=Characteristic.TargetDoorState.CLOSED; // 1
									HRreturnValue="CLOSED";
								break;
						}
						if (DEV_DEBUG) {
							console.log(customizedValues);
							this.log('debug','Target Garage/Barrier Homekit: '+returnValue+' soit en Jeedom:'+cmd.currentValue+" ("+HRreturnValue+")");
						}
						break;
					}
				}	
			break;
			case Characteristic.CurrentDoorState.UUID :
				HRreturnValue="STOPPEDDef";
				returnValue=Characteristic.CurrentDoorState.STOPPED; // if don't know -> STOPPED
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'GARAGE_STATE' || 
						cmd.generic_type == 'BARRIER_STATE') {
						currentValueToTest=cmd.currentValue.toString();
						switch(currentValueToTest) {
								case customizedValues.OPEN.toString() :
									returnValue=Characteristic.CurrentDoorState.OPEN; // 0
									HRreturnValue="OPEN";
								break;
								case customizedValues.CLOSED.toString() :
									returnValue=Characteristic.CurrentDoorState.CLOSED; // 1
									HRreturnValue="CLOSED";
								break;
								case customizedValues.OPENING.toString() :
									returnValue=Characteristic.CurrentDoorState.OPENING; // 2
									HRreturnValue="OPENING";
								break;
								case customizedValues.CLOSING.toString() :
									returnValue=Characteristic.CurrentDoorState.CLOSING; // 3
									HRreturnValue="CLOSING";
								break;
								case customizedValues.STOPPED.toString() :
									returnValue=Characteristic.CurrentDoorState.STOPPED; // 4
									HRreturnValue="STOPPED";
								break;
						}
						if (DEV_DEBUG) {
							console.log(customizedValues);
							this.log('debug','Etat Garage/Barrier Homekit: '+returnValue+' soit en Jeedom:'+cmd.currentValue+" ("+HRreturnValue+")");
						}
						break;
					}
				}
			break;
			// Flaps & windowMoto
			case Characteristic.CurrentPosition.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'FLAP_STATE' && cmd.id == service.cmd_id) {
						returnValue = parseInt(cmd.currentValue);
						returnValue = rangeToPercentage(returnValue, service.minValue, service.maxValue);

						if(service.maxValue == 100) {
							returnValue = returnValue > (service.maxValue-5) ? service.maxValue : returnValue; // >95% is 100% in home (flaps need yearly tunning)
						}

						if(Math.abs(returnValue - service.TargetValue) <= calculateTolerance(service.minValue, service.maxValue)) {service.Moving=Characteristic.PositionState.STOPPED; returnValue=service.TargetValue;}
						else if (service.TargetValue !== undefined && service.Moving===Characteristic.PositionState.STOPPED) {service.TargetValue=undefined;}
						this.log('debug','---------update Blinds Value(refresh):',returnValue,'% soit',cmd.currentValue,' / ',service.maxValue,' : ',positionStateLabel(service.Moving));
						break;
					}
					if (cmd.generic_type == 'FLAP_STATE_CLOSING' && cmd.id == service.cmd_id) {
						returnValue = parseInt(cmd.currentValue);
						returnValue = rangeToPercentage(returnValue, service.minValue, service.maxValue);
						
						if(service.maxValue == 100) {
							returnValue = returnValue > (service.maxValue-5) ? service.maxValue : returnValue; // >95% is 100% in home (flaps need yearly tunning)
						}
						returnValue = 100-returnValue; // invert percentage
						
						if(Math.abs(returnValue - service.TargetValue) <= calculateTolerance(service.minValue, service.maxValue)) {service.Moving=Characteristic.PositionState.STOPPED; returnValue=service.TargetValue;}
						else if (service.TargetValue !== undefined && service.Moving===Characteristic.PositionState.STOPPED) {service.TargetValue=undefined;}
						this.log('debug','---------update Inverted Blinds Value(refresh):',returnValue,'% soit',cmd.currentValue,' / ',service.maxValue,' : ',positionStateLabel(service.Moving));
						break;
					}
					if (cmd.generic_type == 'WINDOW_STATE' && cmd.id == service.cmd_id) {
						returnValue = parseInt(cmd.currentValue);
						returnValue = rangeToPercentage(returnValue, service.minValue, service.maxValue);

						if(Math.abs(returnValue - service.TargetValue) <= calculateTolerance(service.minValue, service.maxValue)) {service.Moving=Characteristic.PositionState.STOPPED; returnValue=service.TargetValue;}
						else if (service.TargetValue !== undefined && service.Moving===Characteristic.PositionState.STOPPED) {service.TargetValue=undefined;}
						this.log('debug','---------update WindowMoto Value(refresh):',returnValue,'% soit',cmd.currentValue,' / ',service.maxValue,' : ',positionStateLabel(service.Moving));
						break;
					}
				}
			break;
			case Characteristic.TargetPosition.UUID :
				if(service.TargetValue === undefined) {
					returnValue = parseInt(service.infos.state.currentValue);
					returnValue = rangeToPercentage(returnValue, service.minValue, service.maxValue);

					if(service.maxValue == 100) {
						returnValue = returnValue > (service.maxValue-5) ? service.maxValue : returnValue; // >95% is 100% in home (flaps need yearly tunning)
					}
					if(service.FlapType=="Closing" && service.Moving!==Characteristic.PositionState.STOPPED) {
						this.log('debug','---------update TargetPosition(Closing)before:',returnValue,'%');
						returnValue=100-returnValue;
					}
				} else {
					returnValue = service.TargetValue;
				}
				this.log('debug','---------update TargetPosition(refresh):',returnValue,'%');
			break;
			case Characteristic.PositionState.UUID :
				if('Moving' in service) {
					returnValue = service.Moving;
				} else {
					returnValue = Characteristic.PositionState.STOPPED;
				}
				this.log('debug','---------update PositionState(refresh):',positionStateLabel(returnValue));
			break;
			case Characteristic.CurrentHorizontalTiltAngle.UUID :
			case Characteristic.TargetHorizontalTiltAngle.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'FLAP_HOR_TILT_STATE') {
						returnValue = parseInt(cmd.currentValue);
						this.log('debug','---------update Blinds HorTilt Value(refresh):',returnValue);
						break;
					}
				}
			break;
			case Characteristic.CurrentVerticalTiltAngle.UUID :
			case Characteristic.TargetVerticalTiltAngle.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'FLAP_VER_TILT_STATE') {
						returnValue = parseInt(cmd.currentValue);
						this.log('debug','---------update Blinds VerTilt Value(refresh):',returnValue);
						break;
					}
				}
			break;
			// Locks
			case Characteristic.LockCurrentState.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'LOCK_STATE') {
						service.target=cmd.currentValue;
						if(cmd.eqType == 'nuki' || (cmd.eqType == 'jeelink' && cmd.real_eqType && cmd.real_eqType == 'nuki')) {
							if (DEV_DEBUG) {this.log('debug','LockCurrentState (nuki) : ',cmd.currentValue);}
							switch(parseInt(cmd.currentValue)) {
								case 0 :
									returnValue=Characteristic.LockCurrentState.SECURED;
									break;
								case 1 :
									returnValue=Characteristic.LockCurrentState.UNSECURED;
									break;
								case 2 :
									returnValue=Characteristic.LockCurrentState.JAMMED;
									break;
								default : 
									returnValue=Characteristic.LockCurrentState.UNKNOWN;
									break;
							}
						// } else if(cmd.eqType == 'thekeys'  || (cmd.eqType == 'jeelink' && cmd.real_eqType && cmd.real_eqType == 'thekeys')) {
						//	if (DEV_DEBUG) this.log('debug','LockCurrentState (thekeys) : ',cmd.currentValue);
						//	returnValue = toBool(cmd.currentValue) === false ? Characteristic.LockCurrentState.SECURED : Characteristic.LockCurrentState.UNSECURED;
						} else {
							if (DEV_DEBUG) {this.log('debug','LockCurrentState : ',cmd.currentValue);}
							returnValue = toBool(cmd.currentValue) === true ? Characteristic.LockCurrentState.SECURED : Characteristic.LockCurrentState.UNSECURED;
						}
					}
				}
			break;
			case Characteristic.LockTargetState.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'LOCK_STATE') {
						let targetVal = cmd.currentValue;
						if(service.target !== undefined) {targetVal=service.target;}
						else {service.target=targetVal;}

						if(cmd.eqType == 'nuki' || (cmd.eqType == 'jeelink' && cmd.real_eqType && cmd.real_eqType == 'nuki')) {
							if (DEV_DEBUG) {this.log('debug','LockTargetState (nuki) : ',cmd.currentValue,'service.target : ',service.target);}
							returnValue = toBool(targetVal) === false ? Characteristic.LockTargetState.SECURED : Characteristic.LockTargetState.UNSECURED;
						// } else if(cmd.eqType == 'thekeys' || (cmd.eqType == 'jeelink' && cmd.real_eqType && cmd.real_eqType == 'thekeys')) {
						//	if (DEV_DEBUG) {this.log('debug','LockTargetState (thekeys) : ',cmd.currentValue);}
						//	returnValue = toBool(cmd.currentValue) === false ? Characteristic.LockTargetState.SECURED : Characteristic.LockTargetState.UNSECURED;
						} else {
							if (DEV_DEBUG) {this.log('debug','LockTargetState : ',cmd.currentValue,'service.target : ',service.target);}
							returnValue = toBool(targetVal) === true ? Characteristic.LockTargetState.SECURED : Characteristic.LockTargetState.UNSECURED;
						}
					}
				}
			break;
			// Speakers
			case Characteristic.Mute.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'SPEAKER_MUTE' && service.infos.mute && cmd.id == service.infos.mute.id) {
						returnValue = toBool(cmd.currentValue);
						break;
					}
				}
				if(returnValue === 0) {
					// no mute status, just verify the volume, if 0 its muted
					for (const cmd of cmdList) {
						if ((cmd.generic_type == 'SPEAKER_VOLUME' || cmd.generic_type == 'VOLUME') && cmd.id == service.infos.volume.id) {
							if(cmd.currentValue == 0) {
								returnValue = true;
							} else {
								returnValue = false;
							}
							break;
						}
					}
				}
			break;
			case Characteristic.Volume.UUID :
				for (const cmd of cmdList) {
					if ((cmd.generic_type == 'SPEAKER_VOLUME' || cmd.generic_type == 'VOLUME') && cmd.id == service.infos.volume.id) {
						returnValue = cmd.currentValue;
						break;
					}
				}
			break;	
			// Battery
			case Characteristic.BatteryLevel.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'BATTERY' && cmd.id == service.cmd_id) {
						if(cmd.currentValue==="") {
							returnValue=100; // Jeedom Cache not yet up to date
						} else {
							returnValue = cmd.currentValue;
						}
						break;
					}
				}
			break;
			case Characteristic.ChargingState.UUID :
				var hasFound = false;
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'BATTERY_CHARGING' && cmd.id == service.infos.batteryCharging.id) {
						returnValue = cmd.currentValue;
						if(returnValue == 0) {
							returnValue = Characteristic.ChargingState.NOT_CHARGING;
						} else {
							returnValue = Characteristic.ChargingState.CHARGING;
						}
						hasFound = true;
						break;
					}
				}
				if(!hasFound) {returnValue = Characteristic.ChargingState.NOT_CHARGEABLE;}
			break;
			// Status
			case Characteristic.StatusLowBattery.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'BATTERY' && cmd.id == service.cmd_id) {
						returnValue = cmd.currentValue;
						if(cmd.currentValue==="" || returnValue > 20) {
							returnValue = Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL;
						} else {
							returnValue = Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW;
						}
						break;
					}
				}
			break;
			case Characteristic.StatusTampered.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'SABOTAGE' && findMyID(service.statusArr,cmd.id) != -1) {
						const eqLogicSabotageInverted=service.sabotageInverted || 0;
						returnValue = eqLogicSabotageInverted==0 ? toBool(cmd.currentValue) : !toBool(cmd.currentValue); // invertBinary ?
						// returnValue = cmd.currentValue;
						if(cmd.currentValue!=="" && returnValue === false) {
							returnValue=Characteristic.StatusTampered.TAMPERED;
						} else {
							returnValue=Characteristic.StatusTampered.NOT_TAMPERED;
						}
						break;
					}
				}
			break;		
			case Characteristic.StatusFault.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'DEFECT' && findMyID(service.statusArr,cmd.id) != -1) {
						returnValue = toBool(cmd.currentValue);
						if(!returnValue) {
							returnValue = Characteristic.StatusFault.NO_FAULT;
						}else {
							returnValue = Characteristic.StatusFault.GENERAL_FAULT;
						}
						break;
					}
				}
			break;
			case Characteristic.StatusActive.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'ACTIVE' && findMyID(service.statusArr,cmd.id) != -1) {
						returnValue = toBool(cmd.currentValue);					
						break;
					}
				}
			break;
			// Consumption
			case Characteristic.CurrentPowerConsumption.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'POWER' && service.infos.power && cmd.id == service.infos.power.id) {
						returnValue = cmd.currentValue;
						if(service.infos.power && service.infos.power.unite && service.infos.power.unite.toLowerCase() == 'kw') {
							returnValue = Math.round(cmd.currentValue*1000);
						}
						this.addEveEntry(service, {power: returnValue});
						break;
					}
				}
			break;
			case Characteristic.TotalPowerConsumption.UUID :
				if (service.infos.consumption) {
					for (const cmd of cmdList) {
						if (cmd.generic_type == 'CONSUMPTION' && cmd.id == service.infos.consumption.id) {
							if(service.infos.consumption.unite && service.infos.consumption.unite.toLowerCase() == 'wh') {
								returnValue = Math.round(cmd.currentValue)/1000;
							} else {
								returnValue = cmd.currentValue;
							}
							break;
						}
					}
				} else {
					returnValue = undefined;
				}
			break;
			// Used ?
			case Characteristic.TimeInterval.UUID :
				returnValue = Date.now();
				returnValue = parseInt(cmdList.timestamp) - returnValue;
				if (returnValue < 0) {returnValue = 0;}
			break;
			case Characteristic.ProgrammableSwitchEvent.UUID :
				if(service.type == 'Multi') {
					for (const cmd of cmdList) {
						if (cmd.generic_type == 'SWITCH_STATELESS_ALLINONE' && cmd.id == service.infos.eventType.id) {
							const numButton = service.ServiceLabelIndex;
							const indexButton = numButton-1;
							
							let buttonSingle,buttonDouble,buttonLong;
					
							if(customizedValues.SINGLE) {
								buttonSingle = customizedValues.SINGLE.split(';');
							} else {
								buttonSingle = [""];
							}
							if(customizedValues.DOUBLE) {
								buttonDouble = customizedValues.DOUBLE.split(';');
							} else {
								buttonDouble = [""];
							}
							if(customizedValues.LONG) {
								buttonLong = customizedValues.LONG.split(';');
							} else {
								buttonLong = [""];
							}
							switch(cmd.currentValue.toString()) {
								case undefined:
									returnValue = undefined;
								break;
								case buttonSingle[indexButton].trim() :
									returnValue = Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS; // 0
								break;
								case buttonDouble[indexButton].trim() :
									returnValue = Characteristic.ProgrammableSwitchEvent.DOUBLE_PRESS; // 1
								break;
								case buttonLong[indexButton].trim() :
									returnValue = Characteristic.ProgrammableSwitchEvent.LONG_PRESS; // 2
								break;
								default :
									returnValue = undefined;
								break;
							}
							break;
						}
					}
				} else if (service.type == 'Mono') {
					// one info per kind of press : the one that changed tells which press it is (without it, nothing was pressed)
					returnValue = undefined;
					if (info && info.generic_type == 'SWITCH_STATELESS_SINGLE') {
						returnValue = Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS; // 0
					} else if (info && info.generic_type == 'SWITCH_STATELESS_DOUBLE') {
						returnValue = Characteristic.ProgrammableSwitchEvent.DOUBLE_PRESS; // 1
					} else if (info && info.generic_type == 'SWITCH_STATELESS_LONG') {
						returnValue = Characteristic.ProgrammableSwitchEvent.LONG_PRESS; // 2
					}
				} else if (service.type == 'Doorbell') {
					returnValue = undefined; // not pressed : 0 is a press
					for (const cmd of cmdList) {
						if (cmd.generic_type == 'DOORBELL_STATE' && cmd.id == service.infos.Single.id) {
							// Only report SINGLE_PRESS when doorbell value is 1 (pressed)
							if (toBool(cmd.currentValue)) {
								returnValue = Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS; // 0
							}
							break;
						}
					}
				}
				this.log('debug','**********GetState ProgrammableSwitchEvent: '+returnValue);
			break;
			case Characteristic.OutletInUse.UUID :
				for (const cmd of cmdList) {
					if (cmd.generic_type == 'ENERGY_INUSE' && cmd.id == service.infos.inuse.id) {
						returnValue = toBool(cmd.currentValue);
						break;
					}
				}
				if(returnValue === 0) {
					for (const cmd of cmdList) {
						if (cmd.generic_type == 'POWER') {
							returnValue = parseFloat(cmd.currentValue) > 1.0 ? true : false;
							break;
						}
					}
				}
				if(returnValue === 0) {
					returnValue = false;
				}
			break;
		}
		// IF Online is 0 -> send no_response, but for the battery : its last level is still true, and when a read fails Homebridge gives the default value to HomeKit (0%)
		const isBattery = [Characteristic.BatteryLevel.UUID, Characteristic.ChargingState.UUID, Characteristic.StatusLowBattery.UUID].includes(characteristic.UUID);
		for (const cmd of cmdList) {
			if (cmd.generic_type == 'ONLINE' && !evenOffline && !isBattery) {
				if(parseInt(cmd.currentValue) === 0) {returnValue='no_response';}
				break;
			}
		}
		return returnValue;
	}
	catch(e){
		this.log('error','Erreur de la fonction getAccessoryValue :',e);
		console.error(e.stack);
	}
};

function positionStateLabel(ps) {
	if(ps == Characteristic.PositionState.DECREASING) {
			return "DECREASING";
	} else if (ps == Characteristic.PositionState.INCREASING) {
			return "INCREASING";
	} 
	return "STOPPED";
}

// -- sanitizeValue
// -- Desc : limit the value to the min and max characteristic + round the float to the same precision than the minStep
// -- Params --
// -- currentValue : value to prepare
// -- characteristic : characteristic containing the props
// -- Return : prepared value
function sanitizeValue(currentValue,characteristic) {
	let val=0;
	if(!characteristic || !characteristic.props || !characteristic.props.format) {// just return the value if no characteristic
		return val;
	}
	
	switch(characteristic.props.format) {
			case Formats.UINT8 :
			case Formats.UINT16:
			case Formats.UINT32 :
			case Formats.UINT64 :
				val = parseInt(currentValue);
				val = Math.abs(val); // unsigned
				if(!val) {val = 0;}
				if(characteristic.props.minValue != null && characteristic.props.minValue != undefined && val < parseInt(characteristic.props.minValue)) {val = parseInt(characteristic.props.minValue);}
				if(characteristic.props.maxValue != null && characteristic.props.maxValue != undefined && val > parseInt(characteristic.props.maxValue)) {val = parseInt(characteristic.props.maxValue);}		
			break;
			case Formats.INT :
				val = parseInt(currentValue);
				if(!val) {val = 0;}
				if(characteristic.props.minValue != null && characteristic.props.minValue != undefined && val < parseInt(characteristic.props.minValue)) {val = parseInt(characteristic.props.minValue);}
				if(characteristic.props.maxValue != null && characteristic.props.maxValue != undefined && val > parseInt(characteristic.props.maxValue)) {val = parseInt(characteristic.props.maxValue);}	
			break;
			case Formats.FLOAT :
				val = minStepRound(parseFloat(currentValue),characteristic);
				if(!val) {val = 0.0;}
				if(characteristic.props.minValue != null && characteristic.props.minValue != undefined && val < parseFloat(characteristic.props.minValue)) {val = parseFloat(characteristic.props.minValue);}
				if(characteristic.props.maxValue != null && characteristic.props.maxValue != undefined && val > parseFloat(characteristic.props.maxValue)) {val = parseFloat(characteristic.props.maxValue);}	
			break;
			case Formats.BOOL :
				val = toBool(currentValue);
				if(!val) {val = false;}
			break;
			case Formats.STRING :
			case Formats.TLV8 :
				if(currentValue !== undefined) {
					val = currentValue.toString();
				}
				if(!val) {val = '';}
			break;
			default :
				val = currentValue;
			break;
	}
	return val;
}

// -- minStepRound
// -- Desc : round the value to the same precision than the minStep
// -- Params --
// -- val : value to round
// -- characteristic : characteristic containing the props
// -- Return : rounded value
function minStepRound(val,characteristic) {
	if(characteristic.props.minStep == null || characteristic.props.minStep == undefined) {
		characteristic.props.minStep = 1;
	}
	const prec = (characteristic.props.minStep.toString().split('.')[1] || []).length;
	if(val) {
		val = val * Math.pow(10, prec);
		val = Math.round(val); // round to the minStep precision
		val = val / Math.pow(10, prec);
	}
	return val;
}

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

// -- command
// -- Desc : Command from Homebridge to execute in Jeedom
// -- Params --
// -- action : command type
// -- value : value to set (if any)
// -- service : from which Homebridge service
// -- Return : nothing
JeedomPlatform.prototype.command = function(action, value, service) {
	try{
		const cmdList = this.jeedomClient.getDeviceCmdFromCache(service.eqID); 
		
		var cmdId = service.cmd_id;
		let found=false;
		// ALARM
		var id_PRESENT,id_AWAY,id_NIGHT;
		if(action == 'SetAlarmMode') {
			if(service.alarm.present && service.alarm.present.mode_id != undefined) {
				id_PRESENT = service.alarm.present.mode_id;
			}
			if(service.alarm.away && service.alarm.away.mode_id != undefined) {
				id_AWAY = 	 service.alarm.away.mode_id;
			}
			if(service.alarm.night && service.alarm.night.mode_id != undefined) {
				id_NIGHT = 	 service.alarm.night.mode_id;
			}
		}
		// /ALARM	
		// THERMOSTAT
		var id_CHAUF,id_CLIM,id_OFF,id_AUTO,id_CHAUF_HC,id_CLIM_HC,id_OFF_HC,id_AUTO_HC;
		if(action == 'TargetHeatingCoolingState') {
			if(service.thermo) {
				if(service.thermo.chauf && service.thermo.chauf.mode_id != undefined) {
					id_CHAUF = 	service.thermo.chauf.mode_id;
				}
				if(service.thermo.clim && service.thermo.clim.mode_id != undefined) {
					id_CLIM = 	service.thermo.clim.mode_id;
				}
				if(service.thermo.off && service.thermo.off.mode_id != undefined) {
					id_OFF = 	service.thermo.off.mode_id;
				}
				if(service.thermo.auto && service.thermo.auto.mode_id != undefined) {
					id_AUTO = 	service.thermo.auto.mode_id;
				}
			}
		} else if(action == 'TargetHeaterCoolerState') {
			if(service.thermoHC) {
				if(service.thermoHC.chauf && service.thermoHC.chauf.mode_id != undefined) {
					id_CHAUF_HC = 	service.thermoHC.chauf.mode_id;
				}
				if(service.thermoHC.clim && service.thermoHC.clim.mode_id != undefined) {
					id_CLIM_HC = 	service.thermoHC.clim.mode_id;
				}
				if(service.thermoHC.off && service.thermoHC.off.mode_id != undefined) {
					id_OFF_HC = 	service.thermoHC.off.mode_id;
				}
				if(service.thermoHC.auto && service.thermoHC.auto.mode_id != undefined) {
					id_AUTO_HC = 	service.thermoHC.auto.mode_id;
				}
			}
		}
		if((action == 'TargetHeatingCoolingState' && value == Characteristic.TargetHeatingCoolingState.OFF && id_OFF == undefined) || (action == 'TargetHeaterCoolerState' && value == HC_TARGET_OFF && id_OFF_HC == undefined)) {
			this.log('warning','Arrêt du thermostat demandé mais pas de commande d\'arrêt configurée (personnalisation des modes du thermostat dans le plugin) : rien n\'est envoyé');
			return; // sinon la valeur partirait vers la commande par défaut du service (l'info consigne), sans effet
		}
		// /THERMOSTAT
		var needToTemporize=0;
		var needToTemporizeSec=0;
		var cmdFound;

		for (const cmd of cmdList) {
			if(!found) {
				switch (cmd.generic_type) {
					case 'MODE_SET_STATE' :
						if(action == 'modeSet' && service.actions[service.modeSwitch] && cmd.id == service.actions[service.modeSwitch].set_state.id) {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						} else if(action == 'modeSetPrevious' && service.actions.set_state_previous && cmd.id == service.actions.set_state_previous.id) {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'FLAP_DOWN' :
						if(action == 'flapDown' && service.actions.down && cmd.id == service.actions.down.id) {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'FLAP_UP' :
						if(action == 'flapUp' && service.actions.up && cmd.id == service.actions.up.id) {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'WINDOW_DOWN' :
						if(action == 'windowDown' && service.actions.down && cmd.id == service.actions.down.id) {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'WINDOW_UP' :
						if(action == 'windowUp' && service.actions.up && cmd.id == service.actions.up.id) {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'FLAP_SLIDER' :
						if(action != 'setValueHorTilt' && action != 'setValueVerTilt' && action != 'flapUp' && action != 'flapDown' && value >= 0 && service.actions.slider && cmd.id == service.actions.slider.id) {// should add action == 'setValue'
							cmdId = cmd.id;
							if (action == 'turnOn' && service.actions.down) {
								cmdId=service.actions.down.id;
							} else if (action == 'turnOff' && service.actions.up) {
								cmdId=service.actions.up.id;
							}								
							found = true;
							cmdFound=cmd.generic_type;
							needToTemporize=0;
						}
					break;
					case 'FLAP_HOR_TILT_SLIDER' :
						if(action == 'setValueHorTilt' && service.actions.HorTiltSlider && cmd.id == service.actions.HorTiltSlider.id) {// should add action == 'setValue'
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
							needToTemporize=500;
						}
					break;
					case 'FLAP_VER_TILT_SLIDER' :
						if(action == 'setValueVerTilt' && service.actions.VerTiltSlider && cmd.id == service.actions.VerTiltSlider.id) {// should add action == 'setValue'
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
							needToTemporize=500;
						}
					break;					
					case 'WINDOW_SLIDER' :
						if(action != 'setValueHorTilt' && action != 'setValueVerTilt' && action != 'windowDown' && action != 'windowUp' && value >= 0 && service.actions.slider && cmd.id == service.actions.slider.id) {// should add action == 'setValue'
							cmdId = cmd.id;
							if (action == 'turnOn' && service.actions.down) {
								cmdId=service.actions.down.id;
							} else if (action == 'turnOff' && service.actions.up) {
								cmdId=service.actions.up.id;
							}		
							// brightness up to 100% in homekit, in Jeedom (Zwave) up to 99 max. Convert to Zwave						
							found = true;
							cmdFound=cmd.generic_type;
							needToTemporize=0;
						}
					break;					
					case 'GB_OPEN' :
						if(action == 'GBopen') {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'GB_CLOSE' :
						if(action == 'GBclose') {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'GB_TOGGLE' :
						if(action == 'GBtoggle' || action == 'GBtoggleSelect') {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'FAUCET_ON' :
						if(action == 'turnOn') {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'FAUCET_OFF' :
						if(action == 'turnOff') {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'IRRIG_ON' :
						if(action == 'turnOn') {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'IRRIG_OFF' :
						if(action == 'turnOff') {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'VALVE_ON' :
						if(action == 'turnOn') {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'VALVE_SET_DURATION' :
						if(action == 'setDuration' && service.actions.setDuration && cmd.id == service.actions.setDuration.id) {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'VALVE_OFF' :
						if(action == 'turnOff') {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'LOCK_OPEN' :
						if(action == 'unsecure') {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'LOCK_CLOSE' :
						if(action == 'secure') {
							cmdId = cmd.id;
							found = true;
							cmdFound=cmd.generic_type;
						}
					break;
					case 'LIGHT_SLIDER' :
						if(action == 'setValueBright' && service.actions.slider && cmd.id == service.actions.slider.id) {
							this.log('debug',action+' : '+cmd.id);
							cmdId = cmd.id;	
							found = true;
							cmdFound=cmd.generic_type;
							if(!service.eqLogic.hasAdaptive) { needToTemporize=900; }
						}
					break;
					case 'FAN_SLIDER' :
					case 'FAN_SPEED' :
						if(action == 'setValue' && service.actions.slider && cmd.id == service.actions.slider.id) {
							cmdId = cmd.id;
							if (action == 'turnOn' && service.actions.on) {
								this.log('info','???????? should never go here ON');
								cmdId=service.actions.on.id;
							} else if (action == 'turnOff' && service.actions.off) {
								this.log('info','???????? should never go here OFF');
								cmdId=service.actions.off.id;
							}		
							found = true;
							cmdFound=cmd.generic_type;
							needToTemporize=900;
						}
					break;
					case 'SPEAKER_SET_VOLUME' :
					case 'SET_VOLUME' :
						if(service.actions.set_volume && cmd.id == service.actions.set_volume.id) {
							if(action == 'setValue') {
								cmdId = cmd.id;
								found = true;
								cmdFound=cmd.generic_type;
								needToTemporize=900;
							} else if(action == 'Mute' || action == 'Unmute') { // only without a mute command
								if(!service.actions.mute_toggle && !service.actions[action == 'Mute' ? 'mute_on' : 'mute_off']) {
									cmdId = cmd.id;
									cmdFound=cmd.generic_type;
									value = action == 'Mute' ? 0 : 10;
									found = true;
								}
							}
						}
					break;
					case 'SPEAKER_MUTE_TOGGLE' :
						if((action == 'Mute' || action == 'Unmute')) {
							if(service.actions.mute_toggle && cmd.id == service.actions.mute_toggle.id && !service.actions[action == 'Mute' ? 'mute_on' : 'mute_off']) {
								if(service.infos.mute && this.getAccessoryValue({UUID:Characteristic.Mute.UUID}, service) === (action == 'Mute')) {return;} // already done : a toggle would do the opposite
								cmdId = cmd.id;
								cmdFound=cmd.generic_type;
								found = true;
							}
						}
					break;
					case 'SPEAKER_MUTE_ON' :
						if(action == 'Mute' && service.actions.mute_on && cmd.id == service.actions.mute_on.id) {
							cmdId = cmd.id;
							cmdFound=cmd.generic_type;
							found = true;
						}
					break;
					case 'SPEAKER_MUTE_OFF' :
						if(action == 'Unmute' && service.actions.mute_off && cmd.id == service.actions.mute_off.id) {
							cmdId = cmd.id;
							cmdFound=cmd.generic_type;
							found = true;
						}
					break;
					case 'LIGHT_ON' :
						if((action == 'turnOn') && service.actions.on && cmd.id == service.actions.on.id) {
							cmdId = cmd.id;					
							cmdFound=cmd.generic_type;
							found = true;
							if(service.OnAfterBrightness) {needToTemporizeSec=20;}
						}
					break;
					case 'ENERGY_ON' :
						if((value == 255 || action == 'turnOn') && service.actions.on && cmd.id == service.actions.on.id) {
							cmdId = cmd.id;			
							cmdFound=cmd.generic_type;							
							found = true;
						}
					break;
					case 'FAN_ON' :
						if((value == 255 || action == 'turnOn') && service.actions.on && cmd.id == service.actions.on.id) {
							cmdId = cmd.id;			
							cmdFound=cmd.generic_type;							
							found = true;
						}
					break;
					case 'SWITCH_ON' :
					case 'CAMERA_RECORD' :
						if((value == 255 || action == 'turnOn') && service.actions.on && cmd.id == service.actions.on.id) {
							cmdId = cmd.id;			
							cmdFound=cmd.generic_type;							
							found = true;
						}
					break;			
					case 'GENERIC_ACTION' :
						if(cmd.subType == 'other' && action == 'Pushed' && service.actions.Push && cmd.id == service.actions.Push.id) {
							cmdId = cmd.id;			
							cmdFound=cmd.generic_type;							
							found = true;
						}
					break;
					case 'PUSH_BUTTON' :
					case 'CAMERA_UP' :
					case 'CAMERA_DOWN' :
					case 'CAMERA_LEFT' :
					case 'CAMERA_RIGHT' :
					case 'CAMERA_ZOOM' :
					case 'CAMERA_DEZOOM' :
					case 'CAMERA_PRESET' :
						if(action == 'Pushed' && service.actions.Push && cmd.id == service.actions.Push.id) {
							cmdId = cmd.id;			
							cmdFound=cmd.generic_type;							
							found = true;
						}
					break;
					case 'LIGHT_OFF' :
						if((action == 'turnOff') && service.actions.off && cmd.id == service.actions.off.id) {
							cmdId = cmd.id;					
							cmdFound=cmd.generic_type;
							found = true;
							if(service.OnAfterBrightness) {needToTemporizeSec=20;}
						}
					break;
					case 'ENERGY_OFF' :
						if((value == 0 || action == 'turnOff') && service.actions.off && cmd.id == service.actions.off.id) {
							cmdId = cmd.id;		
							cmdFound=cmd.generic_type;
							found = true;
						}
					break;
					case 'FAN_OFF' :
						if((value == 0 || action == 'turnOff') && service.actions.off && cmd.id == service.actions.off.id) {
							cmdId = cmd.id;		
							cmdFound=cmd.generic_type;
							found = true;
						}
					break;
					case 'SWITCH_OFF' :
					case 'CAMERA_STOP' :
						if((value == 0 || action == 'turnOff') && service.actions.off && cmd.id == service.actions.off.id) {
							cmdId = cmd.id;		
							cmdFound=cmd.generic_type;
							found = true;
						}
					break;					
					case 'THERMOSTAT_SET_LOCK' :
						if((action == 'turnOn') && service.actions.set_lock && cmd.id == service.actions.set_lock.id) {
							cmdId = cmd.id;				
							cmdFound=cmd.generic_type;							
							found = true;
						}
					break;
					case 'THERMOSTAT_SET_UNLOCK' :
						if((action == 'turnOff') && service.actions.set_unlock && cmd.id == service.actions.set_unlock.id) {
							cmdId = cmd.id;	
							cmdFound=cmd.generic_type;
							found = true;
						}
					break;
					case 'LIGHT_SET_COLOR' :
						if(action == 'setRGB' && service.actions.setcolor && cmd.id == service.actions.setcolor.id) {
							cmdId = cmd.id;
							cmdFound=cmd.generic_type;
							found = true;
							// needToTemporize=500;
						}
					break;
					case 'LIGHT_SET_COLOR_TEMP' :
						if(action == 'setValueTemp' && service.actions.setcolor_temp && cmd.id == service.actions.setcolor_temp.id) {
							cmdId = cmd.id;
							cmdFound=cmd.generic_type;
							found = true;
							needToTemporize=900;
						}
					break;
					case 'ALARM_RELEASED' :
						if(action == 'SetAlarmMode' && value == Characteristic.SecuritySystemTargetState.DISARM) {
							this.log('debug',"ALARM_RELEASED","setAlarmMode=",value,cmd.id);
							cmdId = cmd.id;
							cmdFound=cmd.generic_type;
							found = true;
						}
					break;
					case 'ALARM_SET_MODE' :
						if(action == 'SetAlarmMode' && service.hasAlarmModes) {
							this.log('debug',"ALARM_SET_MODE","SetAlarmMode=",action,value);
							cmdFound=cmd.generic_type;
							if(value == Characteristic.SecuritySystemTargetState.NIGHT_ARM && id_NIGHT != undefined) {
								cmdId = id_NIGHT;
								this.log('debug',"set nuit");
								found = true;
							} else if(value == Characteristic.SecuritySystemTargetState.AWAY_ARM && id_AWAY != undefined) {
								cmdId = id_AWAY;
								this.log('debug',"set absent");
								found = true;
							} else if(value == Characteristic.SecuritySystemTargetState.STAY_ARM && id_PRESENT != undefined) {
								cmdId = id_PRESENT;
								this.log('debug',"set present");
								found = true;
							}
						}
					break;
					case 'ALARM_ARMED' :
						if(action == 'SetAlarmMode' && value != Characteristic.SecuritySystemTargetState.DISARM && !service.hasAlarmModes) {
							this.log('debug',"ALARM_ARMED","SetAlarmMode=",action,cmd.id);
							cmdFound=cmd.generic_type;
							cmdId = cmd.id;
							found = true;
						}
					break;
					case 'THERMOSTAT_SET_SETPOINT' :
						if(action == 'setTargetLevel') {
							// if(value > 0) {
								cmdId = cmd.id;
								cmdFound=cmd.generic_type;
								found = true;
							// }
							needToTemporize=900;
						}
					break;
					case 'THERMOSTAT_HC_SET_SETPOINT_H' :
						if(action == 'setTargetLevelH') {
							if(value > 0) {
								cmdId = cmd.id;
								cmdFound=cmd.generic_type;
								found = true;
							}
							needToTemporize=900;
						}
					break;
					case 'THERMOSTAT_HC_SET_SETPOINT_C' :
						if(action == 'setTargetLevelC') {
							if(value > 0) {
								cmdId = cmd.id;
								cmdFound=cmd.generic_type;
								found = true;
							}
							needToTemporize=900;
						}
					break;
					case 'THERMOSTAT_SET_MODE' :
						if(action == 'TargetHeatingCoolingState') {
							if(value == Characteristic.TargetHeatingCoolingState.OFF && id_OFF != undefined) {
								cmdId = id_OFF;
								this.log('debug',"set OFF");
								found = true;
							} else if(value == Characteristic.TargetHeatingCoolingState.HEAT && id_CHAUF != undefined) {
								cmdId = id_CHAUF;
								this.log('debug',"set CHAUF");
								found = true;
							} else if(value == Characteristic.TargetHeatingCoolingState.COOL && id_CLIM != undefined) {
								cmdId = id_CLIM;
								this.log('debug',"set CLIM");
								found = true;
							} else if(value == Characteristic.TargetHeatingCoolingState.AUTO && id_AUTO != undefined) {
								cmdId = id_AUTO;
								this.log('debug',"set AUTO (commande)");
								found = true;
							} else if(value == Characteristic.TargetHeatingCoolingState.AUTO) {
								cmdId = service.actions.set_setpoint.id;
								value = service.infos.setpoint.currentValue;
								this.log('debug','set AUTO',value);
								found = true;
							}
						}
					break;
					case 'THERMOSTAT_HC_SET_MODE' :
						if(action == 'TargetHeaterCoolerState') {
							if(value == HC_TARGET_OFF && id_OFF_HC != undefined) {
								cmdId = id_OFF_HC;
								this.log('debug',"set OFF");
								found = true;
							} else if(value == Characteristic.TargetHeaterCoolerState.HEAT && id_CHAUF_HC != undefined) {
								cmdId = id_CHAUF_HC;
								this.log('debug',"set CHAUF");
								found = true;
							} else if(value == Characteristic.TargetHeaterCoolerState.COOL && id_CLIM_HC != undefined) {
								cmdId = id_CLIM_HC;
								this.log('debug',"set CLIM");
								found = true;
							} else if(value == Characteristic.TargetHeaterCoolerState.AUTO && id_AUTO_HC != undefined) {
								cmdId = id_AUTO_HC;
								this.log('debug',"set AUTO (commande)");
								found = true;
							} else if(value == Characteristic.TargetHeaterCoolerState.AUTO) {
								cmdId = service.actions.set_setpointH.id;
								value = service.infos.setpointH.currentValue;
								this.log('debug','set AUTO',value);
								found = true;
							}
						}
					break;
				}
			}
		}
		
		if(needToTemporize===0 && needToTemporizeSec===0) {
			if(cmdFound=="LIGHT_ON") {
				if(this.settingLight) {
					if(service.ignoreOnCommandOnBrightnessChange) {
						return;
					}
				}
			}
			this.jeedomClient.executeDeviceAction(cmdId, action, value).then((response) => {
				this.log('info','[Commande envoyée à Jeedom]','cmdId:' + cmdId,'action:' + action,'value: '+value,'generic:'+cmdFound,'response:'+JSON.stringify(response));
			}).catch((err) => {
				this.log('error','Erreur à l\'envoi de la commande ' + action + ' vers ' + service.cmd_id , err);
				if(err && err.stack) { console.error(err.stack); }
			});
		} else if(needToTemporize) {
			// une temporisation par réglage : une scène en change plusieurs en même temps (luminosité et température de couleur, les deux consignes d'un thermostat HC, les deux inclinaisons d'un volet)
			service.temporizators ??= {};
			clearTimeout(service.temporizators[action]);
			service.temporizators[action] = setTimeout(() => {
				if(cmdFound=="FAN_SLIDER" || cmdFound=="FAN_SPEED") {this.settingFan=false;}
				
				this.jeedomClient.executeDeviceAction(cmdId, action, value).then((response) => {
					this.log('info','[Commande T envoyée à Jeedom]','cmdId:' + cmdId,'action:' + action,'value: '+value,'response:'+JSON.stringify(response));
				}).catch((err) => {
					this.log('error','Erreur à l\'envoi de la commande ' + action + ' vers ' + service.cmd_id , err);
					if(err && err.stack) { console.error(err.stack); }
				});
			},needToTemporize);
		} else if(needToTemporizeSec) {
			if(service.temporizatorSec) {clearTimeout(service.temporizatorSec);}
			service.temporizatorSec = setTimeout(() => {
				if(cmdFound=="LIGHT_ON") {
					if(this.settingLight) {
						if(!service.ignoreOnCommandOnBrightnessChange) {
							// if(cmdFound=="LIGHT_ON" && service.infos && service.infos.state_bool && service.infos.state_bool.id) this.jeedomClient.updateModelInfo(service.infos.state_bool.id,true);
							setTimeout(() => {
								this.jeedomClient.executeDeviceAction(cmdId, action, value).then((response) => {
									this.log('info','[Commande ON LATE envoyée à Jeedom]','cmdId:' + cmdId,'action:' + action,'value: '+value,'response:'+JSON.stringify(response));
								}).catch((err) => {
									this.log('error','Erreur à l\'envoi de la commande ' + action + ' vers ' + service.cmd_id , err);
									if(err && err.stack) { console.error(err.stack); }
								});
							},1000);
						}
						return;
					}
				}
				
				this.jeedomClient.executeDeviceAction(cmdId, action, value).then((response) => {
					this.log('info','[Commande T envoyée à Jeedom]','cmdId:' + cmdId,'action:' + action,'value: '+value,'response:'+JSON.stringify(response));
				}).catch((err) => {
					this.log('error','Erreur à l\'envoi de la commande ' + action + ' vers ' + service.cmd_id , err);
					if(err && err.stack) { console.error(err.stack); }
				});
				
			},needToTemporizeSec);
		}
	}
	catch(e){
		this.log('error','Erreur de la fonction command :',e);	
		console.error(e.stack);
	}
};

// -- startPollingUpdate
// -- Desc : Get the last status from Jeedom and act on it (update model and subscribers)
// -- Params --
// -- Return : nothing
JeedomPlatform.prototype.startPollingUpdate = function() {
	if(this.pollingUpdateRunning) {return;}
	this.pollingUpdateRunning = true;
	this.jeedomClient.refreshStates().then((updates) => {
		this.lastPoll = updates.datetime;
		if (updates.result) {
			updates.result.map((update) => {
				if (update.name == 'cmd::update' && 
					update.option.value != undefined && 
					update.option.cmd_id) {
					
					if(this.jeedomClient.updateModelInfo(update.option.cmd_id,update.option.value)){ // Update cachedModel
						this.updateSubscribers(update);// Update subscribers
					}

				} else if(update.name == 'scenario::update' &&
					update.option.state != undefined && 
					update.option.scenario_id) {
					
					if(this.jeedomClient.updateModelScenario(update.option.scenario_id,update.option.state)){ // Update cachedModel
						this.updateSubscribers(update);// Update subscribers
					}
					
				} else if(DEV_DEBUG && update.name == 'eqLogic::update' &&
					update.option.eqLogic_id) {
				
					const cacheState = this.jeedomClient.getDevicePropertiesFromCache(update.option.eqLogic_id);
					this.jeedomClient.getDeviceProperties(update.option.eqLogic_id).then((eqLogic) => {
						if(cacheState && eqLogic && cacheState.isEnable != eqLogic.isEnable) {
							this.log('debug',"Changing Enable in",update.option.eqLogic_id,'from',cacheState.isEnable,'to',eqLogic.isEnable);
							this.jeedomClient.updateModelEq(update.option.eqLogic_id,eqLogic);
						}
					}).catch((e) => {
						this.log('error','Erreur :',e);
					});
					this.log('debug','[Reçu Type non géré]',update.name+' contenu: '+JSON.stringify(update).replace("\n",""));
				} else if(DEV_DEBUG) {
					this.log('debug','[Reçu Type non géré]',update.name+' ou contenu invalide: '+JSON.stringify(update).replace("\n",""));
				}
			});
		}
	}).then(() => {
		this.pollingUpdateRunning = false;
		this.pollingID = setImmediate(() => this.startPollingUpdate());
	}).catch((err) => {
		this.log('error','Erreur de récupération des évènements de mise à jour: ', err);
		if(err && err.stack) { console.error(err.stack); }
		this.pollingUpdateRunning = false;
		this.pollingID = setTimeout(() => { this.log('debug','!!RESTART POLLING AFTER ERROR!!');this.startPollingUpdate(); }, this.pollerPeriod * 2 * 1000);
	});
};

// -- updateSubscribers
// -- Desc : update subcribers in updateSubscriptions array
// -- Params --
// -- update : the update received from Jeedom
// -- Return : nothing
JeedomPlatform.prototype.updateSubscribers = function(update) {
	const updateID = update.option.scenario_id || update.option.cmd_id;
	for (let i = 0; i < this.updateSubscriptions.length; i++) {
		const {characteristic: subCharact, service: subService} = this.updateSubscriptions[i];
		
		// this.log('debug',"update :",updateID,JSON.stringify(subService.infos),JSON.stringify(subService.statusArr),subCharact.UUID);
		const infoFound = findMyID(subService.infos,updateID);
		const statusFound = findMyID(subService.statusArr,updateID);
		if(infoFound !== -1 || statusFound !== -1) {
			let returnValue = this.getAccessoryValue(subCharact, subService, (infoFound !== -1?infoFound:statusFound));
			
			if (returnValue === 'no_response') {
				subCharact.updateValue(new Error('no_response'), undefined, 'fromJeedom');
			} else if(returnValue !== undefined) {
				returnValue = sanitizeValue(returnValue,subCharact);
				const logMessage = 'Cause de modif: "' + (infoFound && infoFound.name ? infoFound.name + '" (' + updateID + ')' : '') + (statusFound && statusFound.name ? statusFound.name + '" (' + updateID + ')' : '') + ' Envoi valeur:' + returnValue;
				if(infoFound !== -1 && infoFound.generic_type=="LIGHT_STATE") { // if it's a LIGHT_STATE
					if(!this.settingLight) { // and it's not currently being modified
						this.log('info','[Commande envoyée à HomeKit]',logMessage+' dans '+subCharact.displayName);
						subCharact.updateValue(returnValue, undefined, 'fromJeedom');
						if(this.useMatter) {this.pushToMatter(subCharact, subService, returnValue, logMessage, infoFound);}
					} else if(DEV_DEBUG) {this.log('debug','//Commande NON envoyée à HomeKit',logMessage);}
				} else if(infoFound !== -1 && (infoFound.generic_type=="FAN_STATE" || infoFound.generic_type=="FAN_SPEED_STATE")) { // if it's a FAN_STATE
					if(!this.settingFan) { // and it's not currently being modified
						this.log('info','[Commande envoyée à HomeKit]',logMessage+' dans '+subCharact.displayName);
						subCharact.updateValue(returnValue, undefined, 'fromJeedom');
						if(this.useMatter && subCharact.UUID == Characteristic.On.UUID) {this.matter.pushFanState(subService, logMessage);} // state and speed are read again : pushed once
					} else if(DEV_DEBUG) {this.log('debug','//Commande NON envoyée à HomeKit',logMessage);}
				} else {
					this.log('info','[Commande envoyée à HomeKit]',logMessage+' dans '+subCharact.displayName);
					subCharact.updateValue(returnValue, undefined, 'fromJeedom');
					if(this.useMatter) {this.pushToMatter(subCharact, subService, returnValue, logMessage, infoFound);}
				}
			} else {continue;}
		}
	}
};

// -- pushToMatter
// -- Desc : forward to Matter a value just sent to HomeKit; each push is a no-op when the service has no Matter accessory
// -- Params --
// -- subCharact : the HomeKit characteristic updated
// -- subService : its service
// -- returnValue : the sanitized value sent to HomeKit
// -- logMessage : the "cause" text of the HomeKit log
// -- infoFound : the Jeedom info that changed (-1 for a status info). Every characteristic of a service is sent again when one of its infos changes :
// --             color pushes, which also set the Matter color mode, are only done when it's their own info that changed
// -- Return : nothing
JeedomPlatform.prototype.pushToMatter = function(subCharact, subService, returnValue, logMessage, infoFound) {
	if(subService.UUID == Service.Thermostat.UUID || subService.UUID == Service.HeaterCooler.UUID) { // thermostats : everything is read again
		this.matter.pushThermostatState(subService, logMessage);
	} else if(subCharact.UUID == Characteristic.On.UUID) {
		this.matter.pushOnOffState(subService, returnValue, logMessage);
	} else if(subCharact.UUID == Characteristic.PositionState.UUID && subService.UUID == Service.WindowCovering.UUID) { // the last of the position characteristics : pushed once, all read again
		this.matter.pushCoveringState(subService, logMessage);
	} else if(subCharact.UUID == Characteristic.Brightness.UUID) {
		this.matter.pushLightLevelState(subService, returnValue, logMessage);
	} else if(subCharact.UUID == Characteristic.Volume.UUID) { // volume and mute are read again : pushed once
		this.matter.pushSpeakerState(subService, logMessage);
	} else if(subCharact.UUID == Characteristic.ColorTemperature.UUID) {
		if(infoFound && infoFound.generic_type == 'LIGHT_COLOR_TEMP') {this.matter.pushLightCtState(subService, returnValue, logMessage);}
	} else if(subCharact.UUID == Characteristic.Hue.UUID) { // a color change updates Hue and Saturation : pushed once, from Hue (both are read again)
		if(infoFound && infoFound.generic_type == 'LIGHT_COLOR') {this.matter.pushLightColorState(subService, logMessage);}
	} else if(subCharact.UUID == Characteristic.CurrentPowerConsumption.UUID && (subService.matterServ || subService.eqLogic.matterServ)) { // the one of the service, or the outlet of the equipment
		this.matter.pushPowerState(subService.matterServ || subService.eqLogic.matterServ, returnValue, logMessage);
	} else if(subCharact.UUID == Characteristic.TotalPowerConsumption.UUID && (subService.matterServ || subService.eqLogic.matterServ)) {
		this.matter.pushEnergyState(subService.matterServ || subService.eqLogic.matterServ, logMessage);
	} else if(subCharact.UUID == Characteristic.MotionDetected.UUID) {
		this.matter.pushMotionState(subService, returnValue, logMessage);
	} else if(subCharact.UUID == Characteristic.Active.UUID && subService.UUID == Service.Valve.UUID) { // state and remaining duration are read again : pushed once
		this.matter.pushValveState(subService, logMessage);
	} else if(subCharact.UUID == Characteristic.OccupancyDetected.UUID) {
		this.matter.pushOccupancyState(subService, returnValue, logMessage);
	} else if(subCharact.UUID == Characteristic.ContactSensorState.UUID) {
		this.matter.pushContactState(subService, returnValue, logMessage);
	} else if(subCharact.UUID == Characteristic.LockCurrentState.UUID) {
		this.matter.pushLockState(subService, logMessage);
	} else if(subCharact.UUID == Characteristic.CurrentTemperature.UUID) {
		this.matter.pushTemperatureState(subService, returnValue, logMessage);
	} else if(subCharact.UUID == Characteristic.CurrentRelativeHumidity.UUID) {
		this.matter.pushHumidityState(subService, returnValue, logMessage);
	} else if(subCharact.UUID == Characteristic.CurrentAmbientLightLevel.UUID) {
		this.matter.pushBrightnessState(subService, returnValue, logMessage);
	} else if(subCharact.UUID == Characteristic.AirQuality.UUID) { // quality and levels are read again : pushed once
		this.matter.pushAirQualityState(subService, logMessage);
	} else if(subCharact.UUID == Characteristic.SmokeDetected.UUID) {
		this.matter.pushSmokeState(subService, returnValue, logMessage);
	} else if(subCharact.UUID == Characteristic.CarbonMonoxideDetected.UUID) {
		this.matter.pushCOState(subService, returnValue, logMessage);
	} else if(subCharact.UUID == Characteristic.CarbonMonoxideLevel.UUID) {
		this.matter.pushCOLevelState(subService, logMessage);
	} else if(subCharact.UUID == Characteristic.LeakDetected.UUID) {
		this.matter.pushLeakState(subService, returnValue, logMessage);
	} else if(subCharact.UUID == Characteristic.CurrentDoorState.UUID || (subCharact.UUID == Characteristic.PositionState.UUID && subService.UUID == Service.Window.UUID)) {
		this.matter.pushClosureState(subService, logMessage);
	} else if(subCharact.UUID == Characteristic.BatteryLevel.UUID) {
		this.matter.pushBatteryPercentState(subService, returnValue, logMessage);
	} else if(subCharact.UUID == Characteristic.ProgrammableSwitchEvent.UUID) {
		this.matter.pushButtonEvent(subService, returnValue, infoFound, logMessage);
	} else if(subCharact.UUID == Characteristic.StatusLowBattery.UUID) {
		this.matter.pushBatteryChargeLevelState(subService, returnValue, logMessage);
	} else if(subCharact.UUID == Characteristic.ChargingState.UUID) {
		this.matter.pushBatteryChargeState(subService, returnValue, logMessage);
	}
};


// -- updateJeedomColorFromHomeKit
// -- Desc : convert HSV value (Homebridge) to html value (Jeedom)
// -- Params --
// -- h : Hue
// -- s : Saturation
// -- v : Value (brightness)
// -- service : service containing the color
// -- Return : rgb object
JeedomPlatform.prototype.updateJeedomColorFromHomeKit = function(h, s, v, service) {
	if (h != null) {
		service.HSBValue.hue = h;
	}
	if (s != null) {
		service.HSBValue.saturation = s;
	}
	if (v != null) {
		service.HSBValue.brightness = v;
	}
	const rgb = HSVtoRGB(service.HSBValue.hue, service.HSBValue.saturation, service.HSBValue.brightness);
	service.RGBValue.red = rgb.r;
	service.RGBValue.green = rgb.g;
	service.RGBValue.blue = rgb.b;
	return rgb;
};

// -- updateHomeKitColorFromJeedom
// -- Desc : convert html value (Jeedom) to HSV value (Homebridge)
// -- Params --
// -- color : html color #121212
// -- service : service containing the color
// -- Return : hsv object
JeedomPlatform.prototype.updateHomeKitColorFromJeedom = function(color, service) {
	if (!color) {
		color = '0,0,0';
	}
	// this.log('debug',"couleur :" + color);
	// var colors = color.split(',');
	const r = hexToR(color);
	const g = hexToG(color);
	const b = hexToB(color);
	service.RGBValue.red = r;
	service.RGBValue.green = g;
	service.RGBValue.blue = b;
	const hsv = RGBtoHSV(r, g, b);
	service.HSBValue.hue = hsv.h;
	service.HSBValue.saturation = hsv.s;
	service.HSBValue.brightness = hsv.v;
	return hsv;
};

// -- syncColorCharacteristics
// -- Desc : set color in jeedom
// -- Params --
// -- rgb : rgb object
// -- service : service to set color to
// -- Return : nothing
JeedomPlatform.prototype.syncColorCharacteristics = function(rgb, service) {
		clearTimeout(service.timeoutIdColorCharacteristics);
		service.timeoutIdColorCharacteristics = setTimeout(() => {
			const rgbColor = rgbToHex(rgb.r, rgb.g, rgb.b);
			if (DEV_DEBUG) {this.log('debug',"---------setRGB : ",rgbColor);}
			this.command('setRGB', rgbColor, service);
		}, 500);
};

// -- RegisterCustomCharacteristics
// -- Desc : Register some custom characteristic in Homebridge
// -- Params --
// -- Return : nothing
function RegisterCustomCharacteristics() {
	// Custom Services and Characteristics	
	class TimeInterval extends Characteristic {
		constructor() {
			super('Time Interval', TimeInterval.UUID);
			this.setProps({
				format : Formats.FLOAT,
				unit : Units.SECONDS,
				maxValue : 21600, // 12 hours
				minValue : 0,
				minStep : 900, // 15 min
				perms : [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	TimeInterval.UUID = '2A6529B5-5825-4AF3-AD52-20288FBDA115';
	Characteristic.TimeInterval=TimeInterval;

	class CurrentPowerConsumption extends Characteristic {
		constructor() {
			super('Consumption', CurrentPowerConsumption.UUID);
			this.setProps({
				format: Formats.FLOAT, // Eve's power is a float ; UINT16 cut negative power (solar injection) and above 65535 W
				unit: 'Watts',
				maxValue: 100000,
				minValue: -100000,
				minStep: 1,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	CurrentPowerConsumption.UUID = 'E863F10D-079E-48FF-8F27-9C2605A29F52';
	Characteristic.CurrentPowerConsumption=CurrentPowerConsumption;

	class TotalPowerConsumption extends Characteristic {
		constructor() {
			super('Total Consumption', TotalPowerConsumption.UUID);
			this.setProps({
				format: Formats.FLOAT,
				unit: 'kWh',
				maxValue: 100000000000,
				minValue: 0,
				minStep: 0.001,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	TotalPowerConsumption.UUID = 'E863F10C-079E-48FF-8F27-9C2605A29F52';
	Characteristic.TotalPowerConsumption=TotalPowerConsumption;

	class UVIndex extends Characteristic {
		constructor() {
			super('UV Index', UVIndex.UUID);
			this.setProps({
				format: Formats.UINT8,
				maxValue: 10,
				minValue: 0,
				minStep: 1,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	UVIndex.UUID = '05ba0fe0-b848-4226-906d-5b64272e05ce';
	Characteristic.UVIndex=UVIndex;

	class AirPressure extends Characteristic {
		constructor() {
			super('Air Pressure', AirPressure.UUID);
			this.setProps({
				format: Formats.UINT16,
				unit: 'hPa',
				maxValue: 1100,
				minValue: 700,
				minStep: 1,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	AirPressure.UUID = 'E863F10F-079E-48FF-8F27-9C2605A29F52';
	Characteristic.AirPressure=AirPressure;

	// contacts helpers, need to identify
	class TimesOpened extends Characteristic {
		constructor() {
			super('TimesOpened', TimesOpened.UUID);
			this.setProps({
				format: Formats.UINT32,
				perms: [ Perms.PAIRED_WRITE, Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	TimesOpened.UUID = 'E863F129-079E-48FF-8F27-9C2605A29F52';
	Characteristic.TimesOpened=TimesOpened;
	
	class Char118 extends Characteristic {
		constructor() {
			super('Char118', Char118.UUID);
			this.setProps({
				format: Formats.UINT32,
				perms: [Perms.PAIRED_WRITE, Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	Char118.UUID = 'E863F118-079E-48FF-8F27-9C2605A29F52';
	Characteristic.Char118=Char118;
	
	class Char119 extends Characteristic {
		constructor() {
			super('Char119', Char119.UUID);
			this.setProps({
				format: Formats.UINT32,
				perms: [Perms.PAIRED_WRITE, Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	Char119.UUID = 'E863F119-079E-48FF-8F27-9C2605A29F52';
	Characteristic.Char119=Char119;
	
	class LastActivation extends Characteristic {
		constructor() {
			super('LastActivation', LastActivation.UUID);
			this.setProps({
				format: Formats.UINT32,
				perms: [Perms.PAIRED_WRITE, Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	LastActivation.UUID = 'E863F11A-079E-48FF-8F27-9C2605A29F52';
	Characteristic.LastActivation=LastActivation;
	
	class ResetTotal extends Characteristic {
		constructor() {
			super('ResetTotal', ResetTotal.UUID);
			this.setProps({
				format: Formats.UINT32,
				perms: [Perms.PAIRED_WRITE, Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	ResetTotal.UUID = 'E863F112-079E-48FF-8F27-9C2605A29F52';
	Characteristic.ResetTotal=ResetTotal;
	// / contacts helpers
	
	// Thermostat helpers (Eve Thermo)
	class ValvePosition extends Characteristic {
		constructor() {
			super('Valve Position', ValvePosition.UUID);
			this.setProps({
				format: Formats.UINT8,
				unit: Units.PERCENTAGE,
				maxValue: 100,
				minValue: 0,
				minStep: 1,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	ValvePosition.UUID = 'E863F12E-079E-48FF-8F27-9C2605A29F52';
	Characteristic.ValvePosition=ValvePosition;
	// /Thermostat helpers

	// Motion Helpers
	class Sensitivity extends Characteristic {
		constructor() {
			super('Sensitivity', Sensitivity.UUID);
			this.setProps({
				format: Formats.UINT16,
				maxValue: 7,
				minValue: 0,
				minStep: 1,
				perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
			});
			this.value = this.getDefaultValue();
		}
	}
	Sensitivity.UUID = 'E863F120-079E-48FF-8F27-9C2605A29F52';
	Characteristic.Sensitivity=Sensitivity;

	class Duration extends Characteristic {
		constructor() {
			super('Duration', Duration.UUID);
			this.setProps({
				format: Formats.UINT16,
				maxValue: 3600,
				minValue: 0,
				minStep: 1,
				perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE],
			});
			this.value = this.getDefaultValue();
		}
	}
	Duration.UUID = 'E863F12D-079E-48FF-8F27-9C2605A29F52';
	Characteristic.Duration=Duration;
	// /Motion Helpers
	
	
	
	class GenericINT extends Characteristic {
		constructor() {
			super('ValueINT', GenericINT.UUID);
			this.setProps({
				format: Formats.INT,
				minStep: 1,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	GenericINT.UUID = '2ACF6D35-4FBF-4688-8787-6D5C4BA3A263';
	Characteristic.GenericINT=GenericINT;
	
	class GenericFLOAT extends Characteristic {
		constructor() {
			super('ValueFLOAT', GenericFLOAT.UUID);
			this.setProps({
				format: Formats.FLOAT,
				minStep: 0.01,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	GenericFLOAT.UUID = '0168A695-70A7-4AF7-A800-417D30055719';
	Characteristic.GenericFLOAT=GenericFLOAT;
	
	class GenericBOOL extends Characteristic {
		constructor() {
			super('ValueBOOL', GenericBOOL.UUID);
			this.setProps({
				format: Formats.BOOL,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	GenericBOOL.UUID = 'D8E3301A-CD20-4AAB-8F70-F80789E6ADCB';
	Characteristic.GenericBOOL=GenericBOOL;

	class GenericSTRING extends Characteristic {
		constructor() {
			super('ValueSTRING', GenericSTRING.UUID);
			this.setProps({
				format: Formats.STRING,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	GenericSTRING.UUID = 'EB19CE11-01F4-47DD-B7DA-B81C0640A5C1';	
	Characteristic.GenericSTRING=GenericSTRING;
	
	class AQI extends Characteristic {
		constructor() {
			super('Index', AQI.UUID);
			this.setProps({
				format: Formats.INT,
				unit: '',
				minStep: 1,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	AQI.UUID = '2ACF6D35-4FBF-4689-8787-6D5C4BA3A263';
	Characteristic.AQI=AQI;

	class PPM extends Characteristic {
		constructor() {
			super('PPM', PPM.UUID);
			this.setProps({
				format: Formats.UINT16,
				perms: [Perms.PAIRED_READ, Perms.HIDDEN],
			});
			this.value = this.getDefaultValue();
		}
	}
	PPM.UUID = 'E863F10B-079E-48FF-8F27-9C2605A29F52';
	Characteristic.PPM=PPM;

	class AQExtraCharacteristic extends Characteristic {
		constructor() {
			super('AQX2', AQExtraCharacteristic.UUID);
			this.setProps({
				format: Formats.DATA,
				perms: [Perms.PAIRED_READ, Perms.HIDDEN],
			});
			this.value = this.getDefaultValue();
		}
	}
	AQExtraCharacteristic.UUID = 'E863F132-079E-48FF-8F27-9C2605A29F52';
	Characteristic.AQExtraCharacteristic=AQExtraCharacteristic;
	
	class WindSpeed extends Characteristic {
		constructor() {
			super('Wind speed', WindSpeed.UUID);
			this.setProps({
				format: Formats.FLOAT,
				unit: 'km/h',
				maxValue: 100,
				minValue: 0,
				minStep: 0.1,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	WindSpeed.UUID = '49C8AE5A-A3A5-41AB-BF1F-12D5654F9F41';
	Characteristic.WindSpeed=WindSpeed;

	class WindDirection extends Characteristic {
		constructor() {
			super('Wind direction', WindDirection.UUID);
			this.setProps({
				format: Formats.STRING,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	WindDirection.UUID = '46f1284c-1912-421b-82f5-eb75008b167e';
	Characteristic.WindDirection=WindDirection;

	class WeatherCondition extends Characteristic {
		constructor() {
			super('Condition', WeatherCondition.UUID);
			this.setProps({
				format: Formats.STRING,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	WeatherCondition.UUID = 'CD65A9AB-85AD-494A-B2BD-2F380084134D';
	Characteristic.WeatherCondition=WeatherCondition;

	class Visibility extends Characteristic {
		constructor() {
			super('Visibility', Visibility.UUID);
			this.setProps({
				format: Formats.UINT8,
				unit: "km",
				maxValue: 200,
				minValue: 0,
				minStep: 1,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	Visibility.UUID = 'd24ecc1e-6fad-4fb5-8137-5af88bd5e857';
	Characteristic.Visibility=Visibility;
	
	class Rain extends Characteristic {
		constructor() {
			super('Rain', Rain.UUID);
			this.setProps({
				format: Formats.BOOL,
				perms: [ Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	Rain.UUID = 'F14EB1AD-E000-4EF4-A54F-0CF07B2E7BE7';
	Characteristic.Rain=Rain;
	
	class Snow extends Characteristic {
		constructor() {
			super('Snow', Snow.UUID);
			this.setProps({
				format: Formats.BOOL,
				perms: [ Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	Snow.UUID = 'F14EB1AD-E000-4CE6-BD0E-384F9EC4D5DD';
	Characteristic.Snow=Snow;
	
	class MinimumTemperature extends Characteristic {
		constructor() {
			super('MinimumTemperature', MinimumTemperature.UUID);
			this.setProps({
				format: Formats.FLOAT,
				unit: Units.CELSIUS,
				maxValue: 100,
				minValue: -40,
				minStep: 0.1,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	MinimumTemperature.UUID = '707B78CA-51AB-4DC9-8630-80A58F07E419';
	Characteristic.MinimumTemperature=MinimumTemperature;
	
	class NoiseLevel extends Characteristic {
		constructor() {
			super('Noise Level', NoiseLevel.UUID);
			this.setProps({
				format: Formats.UINT16, // maxValue 1000 doesn't fit in UINT8
				unit: "dB",
				maxValue: 1000,
				minValue: 0,
				minStep: 1,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	NoiseLevel.UUID = 'b3bbfabc-d78c-5b8d-948c-5dac1ee2cde5';
	Characteristic.NoiseLevel=NoiseLevel;
	
	class NoiseQuality extends Characteristic {
		constructor() {
			super('Noise Quality', NoiseQuality.UUID);
			this.setProps({
				format: Formats.UINT8,
				maxValue: 5,
				minValue: 0,
				minStep: 1,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	NoiseQuality.UUID = '627ea399-29d9-5dc8-9a02-08ae928f73d8';
	
	NoiseQuality.UNKNOWN = 0;
	NoiseQuality.SILENT = 1;
	NoiseQuality.CALM = 2;
	NoiseQuality.LIGHTLYNOISY = 3;
	NoiseQuality.NOISY = 4;
	NoiseQuality.TOONOISY = 5;
	Characteristic.NoiseQuality=NoiseQuality;
	
	class SetDuration extends Characteristic {
		constructor() {
			super('Set Duration', SetDuration.UUID);
			this.setProps({
				format: Formats.UINT32,
				unit: Units.SECONDS,
				maxValue: 3600,
				minValue: 0,
				minStep: 1,
				perms: [Perms.PAIRED_READ, Perms.PAIRED_WRITE, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	SetDuration.UUID = '000000D3-0000-1000-8000-0026BB765291';
	Characteristic.SetDuration=SetDuration;
	
	class RemainingDuration extends Characteristic {
		constructor() {
			super('Remaining Duration', RemainingDuration.UUID);
			this.setProps({
				format: Formats.UINT32,
				unit: Units.SECONDS,
				maxValue: 3600,
				minValue: 0,
				minStep: 1,
				perms: [Perms.PAIRED_READ, Perms.NOTIFY],
			});
			this.value = this.getDefaultValue();
		}
	}
	RemainingDuration.UUID = '000000D4-0000-1000-8000-0026BB765291';
	Characteristic.RemainingDuration=RemainingDuration;
	
	/**
	 * FakeGato History Service
	 */
	// Service.FakeGatoHistoryService=FakeGatoHistoryService;
	// inherits(Service.FakeGatoHistoryService, Service);
	
	/**
	 * Custom Service 'Power Monitor'
	 */

	class PowerMonitor extends Service {
		constructor(displayName, subtype) {
			super(displayName, PowerMonitor.UUID, subtype);
			
			// Required Characteristics
			this.addCharacteristic(Characteristic.CurrentPowerConsumption);
			this.addCharacteristic(Characteristic.TotalPowerConsumption);
	
			// Optional Characteristics
		}
	}
	PowerMonitor.UUID = '0EB29E08-C307-498E-8E1A-4EDC5FF70607';
	Service.PowerMonitor=PowerMonitor;
	
	/**
	 * Custom Service 'Pressure Sensor'
	 */

	class PressureSensor extends Service {
		constructor(displayName, subtype) {
			super(displayName, PressureSensor.UUID, subtype);
			
			// Required Characteristics
			this.addCharacteristic(Characteristic.AirPressure);
	
			// Optional Characteristics
		}
	}
	PressureSensor.UUID = 'E863F00A-079E-48FF-8F27-9C2605A29F52';
	Service.PressureSensor=PressureSensor;
	
	/**
	 * Custom Service 'Noise Sensor'
	 */

	class NoiseSensor extends Service {
		constructor(displayName, subtype) {
			super(displayName, NoiseSensor.UUID, subtype);
			
			// Required Characteristics
			this.addCharacteristic(Characteristic.NoiseLevel);
			this.addCharacteristic(Characteristic.NoiseQuality);
			// Optional Characteristics
		}
	}
	NoiseSensor.UUID = '6237cefc-9f4d-54b2-8033-2eda0053b811';
	Service.NoiseSensor=NoiseSensor;

	/**
	 * Custom Service 'Weather Service'
	 */

	class WeatherService extends Service {
		constructor(displayName, subtype) {
			super(displayName, WeatherService.UUID, subtype);
			
			// Required Characteristics
			this.addCharacteristic(Characteristic.WeatherCondition);
			
			// Optional Characteristics
			this.addOptionalCharacteristic(Characteristic.WindDirection);
			this.addOptionalCharacteristic(Characteristic.WindSpeed);
			// this.addOptionalCharacteristic(Characteristic.WeatherCondition);
			this.addOptionalCharacteristic(Characteristic.UVIndex);
			this.addOptionalCharacteristic(Characteristic.Rain);
			this.addOptionalCharacteristic(Characteristic.Snow);
			this.addOptionalCharacteristic(Characteristic.MinimumTemperature);
		}
	}
	WeatherService.UUID = 'E863F001-079E-48FF-8F27-9C2605A29F52';
	Service.WeatherService=WeatherService;
	
	/**
	 * Custom Service 'EveRoom Service'
	 */

	class EveRoomService extends Service {
		constructor(displayName, subtype) {
			super(displayName, EveRoomService.UUID, subtype);
			
			// Required Characteristics
			this.addCharacteristic(Characteristic.AirQuality);
			// Optional Characteristics
		}
	}
	EveRoomService.UUID = '0000008D-0000-1000-8000-0026BB765291';
	Service.EveRoomService=EveRoomService;
	
	/**
	 * Custom Service 'Custom Service'
	 */

	class CustomService extends Service {
		constructor(displayName, subtype) {
			super(displayName, CustomService.UUID, subtype);
			
			// Required Characteristics

			// Optional Characteristics
			this.addOptionalCharacteristic(Characteristic.Name);
		}
	}
	CustomService.UUID = 'BF0477D3-699A-42F1-BF98-04FCCFE5C8E7';
	Service.CustomService=CustomService;
	
	// End of custom Services and Characteristics	
}

// -- JeedomBridgedAccessory
// -- Desc : Bridged Class, used by Homebridge to construct the Bridged platform object
// -- Params --
// -- services : Services of the Accessory
// -- Return : nothing
function JeedomBridgedAccessory(services) {
	this.services = services;
}

// -- initAccessory
// -- Desc : setting the main Characteristic of the Accessory (Manufacturer, ...) and adding services
// -- Params --
// -- newAccessory : the Accessory to add the services to
// -- Return : nothing
JeedomBridgedAccessory.prototype.initAccessory = function(newAccessory) {
	newAccessory
		.getService(Service.AccessoryInformation)
		.setCharacteristic(Characteristic.Manufacturer, this.manufacturer)
		.setCharacteristic(Characteristic.Model, this.model)
		.setCharacteristic(Characteristic.SerialNumber, this.serialNumber);

	this.addServices(newAccessory,this.services,[]);
};

// -- addServices
// -- Desc : adding the services to the accessory and rebind event if needed
// -- Params --
// -- newAccessory : accessory to add the services too
// -- services : services to be added
// -- Return : nothing
JeedomBridgedAccessory.prototype.addServices = function(newAccessory,services,cachedValues) {
	let service;
	let cachedValue, characteristic;
	for (var s = 0; s < services.length; s++) {
		service = services[s];
		
		if(!newAccessory.getService(service.controlService)){// not exist ?
			this.log('|debug',' Ajout service :'+service.controlService.displayName+' subtype:'+service.controlService.subtype+' cmd_id:'+service.controlService.cmd_id+' UUID:'+service.controlService.UUID);
			newAccessory.addService(service.controlService);
			for (var i = 0; i < service.characteristics.length; i++) {
				characteristic = service.controlService.getCharacteristic(service.characteristics[i]);
				
				cachedValue = cachedValues[service.controlService.subtype+characteristic.displayName];
				if(cachedValue != undefined && cachedValue != null){
					characteristic.updateValue(sanitizeValue(cachedValue,characteristic), undefined, 'fromCache');
				}

				if (characteristic.UUID && characteristic.UUID == Characteristic.CurrentAmbientLightLevel.UUID) {
					characteristic.props.minValue = 0;
				}
				if (characteristic.UUID && characteristic.UUID == Characteristic.CurrentTemperature.UUID) {
					characteristic.props.maxValue = 300;
					characteristic.props.minValue = -50;
					characteristic.props.minStep = 0.01;
				}
				// offline equipment : HomeKit only gets "no response", so start from the last values known by Jeedom instead of the default ones (battery at 0%...)
				const firstValue = characteristic.props.perms.includes(Perms.PAIRED_READ) ? this.platform.getAccessoryValue(characteristic, service.controlService) : undefined;
				if (firstValue === 'no_response') {
					const lastValue = this.platform.getAccessoryValue(characteristic, service.controlService, null, true);
					if (lastValue !== undefined && lastValue !== null) {characteristic.updateValue(sanitizeValue(lastValue,characteristic), undefined, 'fromCache');}
				} else if (this.platform.fakegato && (cachedValue === undefined || cachedValue === null) && firstValue !== undefined && firstValue !== null &&
					[Characteristic.On.UUID, Characteristic.ContactSensorState.UUID, Characteristic.MotionDetected.UUID].includes(characteristic.UUID)) {
					characteristic.updateValue(sanitizeValue(firstValue,characteristic), undefined, 'fromCache'); // new accessory : its first value isn't a change (last activation in Eve)
				}
				this.platform.bindCharacteristicEvents(characteristic, service.controlService);
				this.log('|debug','    Caractéristique :'+characteristic.displayName+' valeur initiale:'+characteristic.value);
			}
		} else {
			this.log('debug','On essaye d\'ajouter un service mais il existe déjà : ',service.controlService);
		}
	}
};

// -- delServices
// -- Desc : deleting the services from the accessory
// -- Params --
// -- accessory : accessory to delete the services from
// -- Return : nothing
JeedomBridgedAccessory.prototype.delServices = function(accessory) {
	let service;
	const cachedValues = [];
	const serviceList = accessory.services.filter((svc) => svc.UUID !== Service.AccessoryInformation.UUID);
	
	serviceList.forEach((svc) => {
		service=svc;
		this.log('|debug', ' Suppression service :' + service.displayName + ' subtype:' + service.subtype + ' UUID:' + service.UUID);
		service.characteristics.forEach((c) => {
			this.log('|debug', '    Caractéristique :' + c.displayName + ' valeur cache:' + c.value);
			cachedValues[service.subtype + c.displayName] = c.value;
		});
		accessory.removeService(service);
	});
	return cachedValues;
};

// calculate the tolerance (in percentage) on a cover/flap position vs its target, to consider it "arrived" (handles motor drift)
function calculateTolerance(min, max) {
	const TOLERANCE_PERCENT = 1; // nominal tolerance %, adjust here if needed
	const span = max - min;
	if (span <= 1) {return 0;} // no range, or a binary state (0 / 1) : 1 raw unit would be 100 %, open and closed would be the same
	const rawTolerance = Math.max(1, Math.round(span * TOLERANCE_PERCENT / 100)); // at least 1 raw unit
	return (rawTolerance / span) * 100; // back to percentage scale, the unit the comparison uses
}

// convert range to percentage
function rangeToPercentage(value, min, max) {
	if(min == 0 && max == 100) { return value; }
	return Math.floor(((value - min) / (max - min)) * 100);
}

// convert percentage to range
function percentageToRange(percentage, min, max) {
	if(min == 0 && max == 100) { return percentage; }
	return Math.ceil((percentage / 100) * (max - min) + min);
}

// -- hexToR
// -- Desc : take the R value in a html color string
// -- Params --
// -- h : html color string
// -- Return : R value
function hexToR(h) {
	return parseInt((cutHex(h)).substring(0, 2), 16);
}

// -- hexToG
// -- Desc : take the G value in a html color string
// -- Params --
// -- h : html color string
// -- Return : G value
function hexToG(h) {
	return parseInt((cutHex(h)).substring(2, 4), 16);
}

// -- hexToB
// -- Desc : take the B value in a html color string
// -- Params --
// -- h : html color string
// -- Return : B value
function hexToB(h) {
	return parseInt((cutHex(h)).substring(4, 6), 16);
}

// -- cutHex
// -- Desc : trim the #
// -- Params --
// -- h : html color string
// -- Return : numeric value of html color
function cutHex(h) {
	return h.charAt(0) === '#' ? h.substring(1, 7) : h;
}

// -- rgbToHex
// -- Desc : transform separated R G B into html color
// -- Params --
// -- R : Red value
// -- G : Green value
// -- B : Blue value
// -- Return : html color
function rgbToHex(R, G, B) {
	return '#' + toHex(R) + toHex(G) + toHex(B);
}

// -- toHex
// -- Desc : Transform to hex
// -- Params --
// -- n : number
// -- Return : hex value
function toHex(n) {
	return parseInt(n,10).toString(16).padStart(2, '0');
}

// -- HSVtoRGB
// -- Desc : Transofrm HSV to RGB
// -- Params --
// -- hue : Hue value
// -- saturation : Saturation value
// -- value : value (brightness) value
// -- Return : RGB object
function HSVtoRGB(hue, saturation, _value) {
	let h = hue / 360.0;
	let s = saturation / 100.0;
	let v = 1.0;
	let r, g, b;
	if (arguments.length === 1) {
		s = h.s;
		v = 1.0;
		h = h.h;
	}
	const i = Math.floor(h * 6);
	const f = h * 6 - i;
	const p = v * (1 - s);
	const q = v * (1 - f * s);
	const t = v * (1 - (1 - f) * s);
	switch (i % 6) {
	case 0:
		r = v;
		g = t;
		b = p;
		break;
	case 1:
		r = q;
		g = v;
		b = p;
		break;
	case 2:
		r = p;
		g = v;
		b = t;
		break;
	case 3:
		r = p;
		g = q;
		b = v;
		break;
	case 4:
		r = t;
		g = p;
		b = v;
		break;
	case 5:
		r = v;
		g = p;
		b = q;
		break;
	}
	return {
		r : Math.round(r * 255),
		g : Math.round(g * 255),
		b : Math.round(b * 255),
	};
}

// -- RGBtoHSV
// -- Desc : Transofrm RGB to HSV
// -- Params --
// -- r : Red value
// -- g : Green value
// -- b : Blue value
// -- Return : HSV object
function RGBtoHSV(r, g, b) {
	if (arguments.length === 1) {
		r = r.r;
		g = r.g;
		b = r.b;
	}
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	const d = max - min;
	let h;
	const s = (max === 0 ? 0 : d / max);
	const v = max / 255;

	switch (max) {
	case min:
		h = 0;
		break;
	case r:
		h = (g - b) + d * (g < b ? 6 : 0);
		h /= 6 * d;
		break;
	case g:
		h = (b - r) + d * 2;
		h /= 6 * d;
		break;
	case b:
		h = (r - g) + d * 4;
		h /= 6 * d;
		break;
	}

	return {
		h : h * 360.0,
		s : s * 100.0,
		v : v * 100.0,
	};
}

// names of an "off" mode, lowercase and without accents (same list as the plugin's modal, desktop/modal/object.homebridge.php)
const THERMO_OFF_NAMES = ['off','stop','stopped','arret','arrete','arreter','eteint','eteindre','detenido','apagado','verhaftet','aus','preso','fora'];

// names of a heating / cooling state (Info/Thermostat Etat (nom) or Info/Thermostat HC Etat (nom)), lowercase and without accents
const THERMO_HEATING_NAMES = ['heat','heating','chauffage','chauffe','chaud','calefaccion','heizung','heizen','aquecimento'];
const THERMO_COOLING_NAMES = ['cool','cooling','climatisation','refroidissement','froid','clim','climatizacion','klimaanlage','kuhlen','ar condicionado','arrefecimento'];

// off for a thermostat HC : not a TargetHeaterCoolerState value (0 auto / 1 heat / 2 cool), sent to command() by the Active characteristic to turn it off (see setAccessoryValue)
const HC_TARGET_OFF = 3;

// -- hcLastTarget
// -- Desc : target mode of a thermostat HC to turn it on with : its last one (set from Apple Home or read from Jeedom), else Chauffer if configured, else Refroidir, else Auto
function hcLastTarget(service) {
	if (service.hcLastTarget !== undefined && service.hcLastTarget !== null && service.hcLastTarget !== HC_TARGET_OFF && !(service.thermoHC && service.thermoHC.hideAuto && service.hcLastTarget == Characteristic.TargetHeaterCoolerState.AUTO)) {return service.hcLastTarget;}
	if (service.thermoHC && service.thermoHC.chauf) {return Characteristic.TargetHeaterCoolerState.HEAT;}
	if (service.thermoHC && service.thermoHC.clim) {return Characteristic.TargetHeaterCoolerState.COOL;}
	return Characteristic.TargetHeaterCoolerState.AUTO;
}

// -- thermoHCActive
// -- Desc : whether a thermostat HC is on : its Info/Thermostat HC Etat (binary) if any, else its mode (Info/Thermostat HC Mode) isn't the off one
// -- Params --
// -- service : the HeaterCooler service (service.infos.state / service.infos.mode, service.thermoHC)
// -- cmdList : the commands of its equipment
// -- Return : true if on
function thermoHCActive(service, cmdList) {
	const find = (info) => (info ? cmdList.find((cmd) => cmd.id == info.id) : null);
	const state = find(service.infos.state);
	if (state) {return state.currentValue == 1 || state.currentValue === true || String(state.currentValue).toLowerCase() === 'true';}
	const mode = find(service.infos.mode);
	if (mode && isEmptyMode(mode.currentValue)) {return service.getCharacteristic(Characteristic.Active).value == Characteristic.Active.ACTIVE;} // empty value before the new mode : unchanged
	if (mode) {return thermoModeOf(mode.currentValue, service.thermoHC) !== 'off';}
	return true;
}

// -- garageAlreadyThere
// -- Desc : whether a garage door / gate is already in (or moving to) the state asked by HomeKit, to not send its toggle (which would reverse it)
// -- Params --
// -- current : its CurrentDoorState (from its Info/Garage état ouvrant or Info/Portail état ouvrant)
// -- target : the TargetDoorState asked
// -- Return : true if open or opening and open is asked, or closed or closing and close is asked (stopped or unknown : false, the toggle is sent as before)
function garageAlreadyThere(current, target) {
	const D = Characteristic.CurrentDoorState;
	if (parseInt(target) === Characteristic.TargetDoorState.OPEN) {return current === D.OPEN || current === D.OPENING;}
	if (parseInt(target) === Characteristic.TargetDoorState.CLOSED) {return current === D.CLOSED || current === D.CLOSING;}
	return false;
}

// -- normalizeModeName
// -- Desc : name of a mode, lowercase, without accents nor spaces around ("Éteint " -> "eteint")
function normalizeModeName(name) {
	return String(name).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

// -- isEmptyMode
// -- Desc : whether a mode info holds an empty value (a virtual action first sets its info to '' then to the new mode, about 1 s later) : the shown mode is then kept
function isEmptyMode(value) {
	return typeof value === 'string' && value.trim() === '';
}

// -- thermoAutoConfig
// -- Desc : the Auto line of a thermostat's modes customisation (HBThermoModes.Auto) : 'id|name' = a mode command run by Auto (modes.auto),
// --        'HIDE' = Auto not offered in Apple Home (modes.hideAuto), anything else ('SETPOINT', 'NOT', none) = Auto sends the setpoint again (as before)
// -- Params --
// -- auto : HBThermoModes.Auto
// -- modes : service.thermo or service.thermoHC
function thermoAutoConfig(auto, modes) {
	if (!auto || !modes) {return;}
	if (auto === 'HIDE') {
		modes.hideAuto = true;
	} else if (auto !== 'SETPOINT' && auto !== 'NOT' && auto.indexOf('|') !== -1) {
		const splitted = auto.split('|');
		modes.auto = {mode_id: splitted[0], mode_label: splitted.slice(1).join('|')};
	}
}

// -- thermoModeOf
// -- Desc : mode of a thermostat from the value of its mode info (Info/Thermostat Mode or Info/Thermostat HC Mode) :
// --        the names of the mode commands configured in the plugin first (Éteint / Chauffer / Refroidir), then the usual names of an "off" mode,
// --        all compared without case, accents nor spaces around
// -- Params --
// -- value : the value of the mode info
// -- modes : service.thermo or service.thermoHC ({off, chauf, clim}, each with its mode_label)
// -- Return : 'off', 'heat', 'cool', 'auto' (the Auto command configured), or null for any other mode (shown as auto)
function thermoModeOf(value, modes) {
	if (value === undefined || value === null) {return 'off';}
	const name = normalizeModeName(value);
	const label = (mode) => ((mode && mode.mode_label !== undefined) ? normalizeModeName(mode.mode_label) : null);
	if (modes) {
		if (name === label(modes.off)) {return 'off';}
		if (name === label(modes.clim)) {return 'cool';}
		if (name === label(modes.chauf)) {return 'heat';}
		if (name === label(modes.auto)) {return 'auto';}
	}
	if (THERMO_OFF_NAMES.includes(name)) {return 'off';}
	return null;
}

// -- findMyID
// -- Desc : search an id in an object
// -- Params --
// -- id : id to find
// -- Return : Object found
// date of the last change known by Jeedom when Homebridge started (last launch of a scenario), for the "last activation" in Eve
function jeedomChangeDate(service) {
	const infos = service.infos || {};
	if (infos.scenario) {return infos.scenario.lastLaunch;}
	const info = infos.opening || infos.presence || infos.state_bool || infos.state;
	return info ? info.valueDate : undefined;
}

function findMyID(obj,id) {
	if (!obj) {return -1;}
	for(const key in obj) {
        if( obj.hasOwnProperty(key) && obj[key] && obj[key].id==id) {
			return obj[key];
        }
    }
	return -1;
}
