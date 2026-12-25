# homebridge-jeedom

Homebridge plugin for Jeedom.

[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/NebzHB/homebridge-jeedom/badge)](https://scorecard.dev/viewer/?uri=github.com/NebzHB/homebridge-jeedom)

| Branch | Build |
|---|---|
| `alpha` | [![Build (alpha)](https://github.com/NebzHB/homebridge-jeedom/actions/workflows/build.yml/badge.svg?branch=alpha)](https://github.com/NebzHB/homebridge-jeedom/actions/workflows/build.yml?query=branch%3Aalpha) |
| `beta` | [![Build (beta)](https://github.com/NebzHB/homebridge-jeedom/actions/workflows/build.yml/badge.svg?branch=beta)](https://github.com/NebzHB/homebridge-jeedom/actions/workflows/build.yml?query=branch%3Abeta) |
| `master` | [![Build (master)](https://github.com/NebzHB/homebridge-jeedom/actions/workflows/build.yml/badge.svg?branch=master)](https://github.com/NebzHB/homebridge-jeedom/actions/workflows/build.yml?query=branch%3Amaster) |

## Support Matter

### Prérequis

- **Homebridge 2.5.1 minimum, 2.6.0 conseillé** (installé par les dépendances du plugin Jeedom). Les versions précédentes ont des bugs Matter que le plugin ne contourne pas (couleurs des lumières, température des thermostats, accessoires perdus du cache, variation continue).
- Matter activé dans la configuration du plugin Jeedom.

### Types supportés

Les équipements, les types génériques et les réglages sont les mêmes que pour HomeKit.

| Dans Jeedom | Type Matter | Ce qui passe |
|---|---|---|
| Prises, interrupteurs, scénarios | `OnOffPlugInUnit` | on/off |
| Lumières | `OnOffLight`, `DimmableLight`, `ColorTemperatureLight`, `ExtendedColorLight` | on/off, luminosité, température de couleur, couleur |
| Volets | `WindowCovering` | position, mouvement, stop, inclinaison des lames |
| Serrures | `DoorLock` | verrouiller, déverrouiller, état (coincée comprise) |
| Thermostats | `Thermostat` | température, consigne(s), mode, chauffe ou refroidit |
| Ventilateurs | `Fan` | on/off, vitesse en %, bas / moyen / haut |
| Garages, portails, fenêtres motorisées | `Closure` | ouvrir, fermer, état et mouvement |
| Robinets, irrigation, valves | `WaterValve` | ouvrir, fermer, durée et durée restante |
| Télécommandes, interrupteurs programmables, sonnettes | `GenericSwitch` | appuis simple, double et long |
| Actions génériques, boutons push, volets sans état | `OnOffPlugInUnit` | une prise par bouton, qui revient à off après 0,5 s |
| Modes (plugin Mode) | `OnOffPlugInUnit` | une prise par mode, allumée pour le mode actuel |
| Haut-parleurs | `Speaker` | volume, son coupé |
| Mouvement et présence | `OccupancySensor` | détection |
| Porte, fenêtre | `ContactSensor` | ouvert, fermé |
| Température, humidité, luminosité, météo (température et humidité) | `TemperatureSensor`, `HumiditySensor`, `LightSensor` | valeur |
| Fumée, CO | `SmokeCoAlarm` | alarme, niveau de CO en ppm |
| Fuite d'eau, inondation | `WaterLeakDetector` | détection |
| Qualité d'air | `AirQualitySensor` | qualité, CO2 en ppm, PM2.5 en µg/m³ |
| Puissance, consommation, production | ajoutées à l'accessoire, ou `ElectricalSensor` | puissance, énergie importée et exportée |
| Batterie | `powerSource`, ajouté à chaque accessoire de l'équipement | niveau, alerte de niveau bas, charge |

**Pas envoyé en Matter** (reste en HomeKit) : alarme, sirènes, caméras, pression, bruit, UV, vent, pluie, chocs, sabotage et infos génériques.

Détails par type :

- **Lumières** : le type Matter dépend des commandes Jeedom :
  - sans Action/Lumière Slider : on/off (même avec une couleur) ;
  - slider seul : variateur ;
  - slider + température couleur (info et action) : température couleur, avec la plage min/max de l'action ;
  - slider + couleur (info et action) : couleur + température couleur. Sans action température couleur, la température couleur est émulée en RGB (153 à 500 mireds).
  - Allumer une lumière sans Action/Lumière On la rallume à sa dernière luminosité.
- **Volets** : le stop utilise Action/Volet Bouton Stop (sans elle, le volet continue et le log l'indique). Matter n'a qu'une inclinaison : l'horizontale d'abord, sinon la verticale.
- **Thermostats à une consigne** : Chauffer et Éteint, plus Refroidir s'il est configuré dans le plugin Jeedom. Pas de mode Auto, car Matter lui demande deux consignes : le mode Auto ou manuel de Jeedom s'affiche Chauffer (ou Refroidir sur un thermostat réversible en train de refroidir).
- **Thermostats à deux consignes (HC)** : Chauffer, Refroidir, Auto et Éteint, selon la configuration des modes dans le plugin Jeedom. Matter impose une consigne de climatisation au moins égale à celle du chauffage.
- **Consignes des thermostats** : arrondies à 0,5 °C, avec les mêmes limites que dans HomeKit.
- **Ventilateurs** : bas = 33 %, moyen = 66 %, haut = 100 %. Sans commande de vitesse : off et haut seulement.
- **Garages, portails, fenêtres motorisées** : le stop est refusé (pas de type générique dans Jeedom), et une fenêtre n'accepte pas de pourcentage. Une commande à impulsion n'est pas envoyée si l'ouvrant est déjà dans la position demandée.
- **Télécommandes** : un seul accessoire par équipement, avec un bouton par numéro. Seuls les appuis configurés dans Jeedom sont déclarés. Une sonnette est un bouton à appui simple.
- **Modes** : éteindre le mode actuel revient au mode précédent.
- **Haut-parleurs** : sans commande pour couper le son, le volume est mis à 0, puis remis à sa dernière valeur.
- **Fumée et CO** sur le même équipement : deux accessoires.
- **Puissance, consommation et production** (`POWER`, `CONSUMPTION`, `PRODUCTION`) :
  - la consommation est envoyée en énergie importée et la production en énergie exportée. Sans commande `PRODUCTION`, une consommation négative est envoyée en énergie exportée ;
  - multi-prises : elles sont rattachées à chaque prise dans l'ordre des commandes, s'il y en a autant que de prises ;
  - autres équipements : elles sont ajoutées à l'accessoire quand il n'y a qu'une chose à commander (lumière, volet, ventilateur…). Sinon (compteur, triphasé, capteurs seuls…), elles ont leur propre `ElectricalSensor`, un par puissance, avec l'énergie sur le premier seulement.
- **Batterie** : l'état de charge demande une commande `BATTERY_CHARGING`, sinon il est « inconnu » (en charge avec un niveau > 95 % = « pleine charge »). Chaque accessoire d'un même équipement étant une tuile distincte dans Maison, la batterie apparaît sur chacune.

### Fonctionnement

- **Nom** : le nom de l'équipement (32 octets maximum en Matter : une lettre accentuée compte double). La pièce et le nom d'origine (`Pièce>Nom`) sont dans le fabricant, l'id Jeedom dans le numéro de série.
- **Identifier** (Maison, ou à l'ajout du pont) : l'accessoire est noté dans le log et une notification s'affiche sur la page de configuration du plugin Jeedom.
- **Commandes** : Homebridge affiche l'état demandé dès que la commande est envoyée. Le plugin renvoie donc l'état réel de Jeedom un peu après, au cas où l'équipement n'aurait pas suivi (20 s pour une serrure).
- **Commande absente dans Jeedom** (verrouiller, mode de thermostat, stop d'un garage…) : l'ordre est refusé, le contrôleur garde l'ancien état et rien n'est envoyé.
- **Équipement en erreur à la création** : il est laissé de côté, avec l'erreur dans le log, et les autres continuent de fonctionner.
- **Après un redémarrage de Homebridge** : Homebridge et matter.js gardent l'état des accessoires Matter en cache (celui du démarrage précédent). Le plugin renvoie l'état actuel de Jeedom une fois les accessoires enregistrés : états, plages, nom et pièce. Le log indique `[Matter] <nom> : état remis à jour (...)` pour chaque accessoire corrigé.
- **Suppression** : un équipement retiré, désactivé ou décoché dans Jeedom est aussi retiré de Matter (y compris ce qui reste dans le cache Matter).

### Limitations connues du plugin

- **Consommation ou production sans puissance** : sur une prise, la valeur Matter n'est lue qu'au démarrage (pas de mise à jour en direct). Sur un autre équipement, elle n'est pas envoyée.
- **Production** : n'existe pas en HomeKit (ni caractéristique HAP, ni Eve), visible uniquement en Matter.
- **Lumières** :
  - un variateur maintenu (variation continue) : matter.js va directement au maximum (ou au minimum) et Jeedom reçoit cette luminosité ; le relâchement n'arrête rien ;
  - la variation continue de la température couleur (`move` / `step`) n'est pas transmise à Jeedom ;
  - une lumière couleur sans slider reste on/off (toute lumière Matter couleur a un niveau).
- **Commande ajoutée dans Jeedom à un accessoire Matter existant** (ex. une puissance sur une prise) : elle n'apparaît pas en Matter tant que l'accessoire n'est pas recréé (Homebridge ne compare pas ces clusters au redémarrage). Le plugin l'indique une fois dans le log au démarrage et n'envoie plus cette valeur ; pour recréer l'accessoire : décocher l'équipement pour Homebridge, redémarrer, le recocher et redémarrer.
- **Luminosité inférieure à 1 lux** : envoyée comme 1 lux.

### Limitations connues côté Homebridge / matter.js

- **Erreurs non remontées** : Homebridge ne renvoie pas au plugin les erreurs de mise à jour d'un état Matter ; elles sont seulement dans son propre log (`Failed to update Matter accessory state`).
- **Nom des boutons d'une télécommande** : Homebridge ne le transmet que comme une étiquette (`tagList`), que les applications n'affichent pas forcément.
- **Avertissement `Identify.TriggerEffect missing`** (log debug) sur les lumières et prises : la commande Identify de Homebridge n'implémente pas TriggerEffect. Sans effet connu sur Apple Home.

### Limitations connues côté Apple Home / iOS

Ces restrictions viennent de l'app Apple Maison et de sa gestion de Matter, pas du plugin :

- **Le bridge Matter s'affiche "Matter Accessory" dans Maison, pas "Jeedom".** C'est documenté par le projet matter.js lui-même : Apple ignore systématiquement le nom fourni pour le bridge racine et affiche toujours "Matter Accessory", quelle que soit la configuration. En revanche, les accessoires à l'intérieur du bridge (interrupteurs, scénarios, etc.) sont bien nommés correctement.
- **Maison n'affiche pas encore les garages, portails et fenêtres motorisées (`Closure`), les robinets et valves (`WaterValve`) ni les haut-parleurs (`Speaker`) en Matter.** Ils restent disponibles en HomeKit. Un `ElectricalSensor` n'a pas de tuile non plus, ses valeurs vont dans la section Énergie.
- **La suppression d'un accessoire dans Maison ne nettoie pas toujours le fabric Matter.** Il peut rester une trace de l'appairage ; dans ce cas il faut aussi le supprimer depuis Réglages iOS (Maison > ... > Réglages du domicile > Services connectés et/ou Réglages du téléphone > Général > Accessoires Matter).
- **Des erreurs `unsupported path: Status=195` peuvent apparaître dans les logs matter.js.** Apple interroge des clusters (`BridgedBasicInformation`, OTA) sur le root endpoint du bridge alors qu'ils n'existent pas à cet endroit selon le standard Matter. Ces erreurs sont inoffensives et sans rapport avec un bug du plugin.
- **La puissance instantanée s'affiche dans le résumé Énergie de Maison, mais pas la conso totale/cumulée.** Le plugin envoie bien les deux clusters Matter (`electricalPowerMeasurement` et `electricalEnergyMeasurement`). L'affichage du cumul/historique par Apple Home n'est pas encore fiable pour des accessoires Matter tiers ([homebridge#3942](https://github.com/homebridge/homebridge/issues/3942), [homebridge#3989](https://github.com/homebridge/homebridge/issues/3989)). Côté HAP classique, ce suivi fonctionne via l'app Eve (caractéristiques Eve et fakegato).
- **Lumières couleur** : Maison affiche le dernier attribut couleur modifié (couleur ou température couleur), quel que soit le mode couleur annoncé. Le plugin n'envoie donc que les valeurs du mode en cours.

### À venir

- Robots aspirateurs
- Qualité d'air : PM10
