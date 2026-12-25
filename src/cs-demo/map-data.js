/**
 * CS2 competitive map radar metadata, world-to-radar projection, and local radar image lookup.
 * Zero-dependency Node ESM module.
 *
 * Overview calibration values (`pos_x`, `pos_y`, `scale`, `rotate`, `zoom`, `lowerAltitude`)
 * match Valve's Source 2 `resource/overviews/<map>.txt` files for 1024x1024 radar textures.
 */

import fs from 'node:fs';
import path from 'node:path';

/**
 * @typedef {object} BombSiteAnchor
 * @property {number} x Source 2 world X coordinate.
 * @property {number} y Source 2 world Y coordinate.
 * @property {number} [z] Optional Source 2 world Z coordinate (used for multi-level maps).
 * @property {'upper'|'lower'} [level] Optional floor indicator for multi-level maps.
 */

/**
 * @typedef {object} MapCalloutAnchor
 * @property {string} name Official/standard CS2 callout identifier (e.g. `'BombsiteA'`, `'SideHall'`).
 * @property {string} zh Concise Chinese display name for UI overlays and captions.
 * @property {number} x Source 2 world X coordinate.
 * @property {number} y Source 2 world Y coordinate.
 * @property {number} [z] Optional Source 2 world Z coordinate.
 * @property {'upper'|'lower'} [level] Optional floor indicator for multi-level maps.
 * @property {number} radius Matching radius in Source 2 world units.
 */

/**
 * @typedef {object} ResolvedCallout
 * @property {string} name English / CS2 callout identifier.
 * @property {string} zh Chinese display name (or humanized fallback when unknown).
 * @property {string} label Preferred display label (`zh`, or `name` if empty).
 * @property {'place_name'|'callout'|'bombsite'} source Resolution source.
 */

/**
 * @typedef {object} Cs2MapMeta
 * @property {string} name Normalized map identifier (e.g. `'de_ancient'`).
 * @property {string} displayName Human-readable map title.
 * @property {number} pos_x World X coordinate at radar pixel `(0, 0)` (top-left corner).
 * @property {number} pos_y World Y coordinate at radar pixel `(0, 0)` (top-left corner).
 * @property {number} scale Source 2 world units per pixel on the reference 1024x1024 radar.
 * @property {number} [rotate] Optional Valve overview `rotate` flag.
 * @property {number} [zoom] Optional Valve overview `zoom` factor.
 * @property {number} [lowerAltitude] Z-threshold below which entities render on the `'lower'` layer.
 * @property {{ A: BombSiteAnchor, B: BombSiteAnchor }} bombSites Approximate bombsite centers in world units.
 * @property {readonly Readonly<MapCalloutAnchor>[]} [callouts] Calibrated competitive callout anchors in world units.
 * @property {string} accentColor Hex accent color for UI badges and fallback radar overlays.
 * @property {boolean} [isFallback] True when synthesized for an unknown or workshop map.
 */

/**
 * Official CS2 competitive map metadata keyed by normalized map name.
 * `de_ancient` bombsite anchors are verified from real CS2 demo `bomb_planted` events and
 * its `callouts` anchors are empirically calibrated from real CS2 demo `last_place_name` clusters;
 * `de_mirage` and `de_inferno` bombsites derive from Valve overview `bombA`/`bombB` ratios;
 * remaining callout anchors are calibrated against the official 1024x1024 Source 2 radar textures.
 *
 * @type {Readonly<Record<string, Readonly<Cs2MapMeta>>>}
 */
export const MAP_METADATA = Object.freeze({
  de_mirage: Object.freeze({
    name: 'de_mirage',
    displayName: 'Mirage',
    pos_x: -3230,
    pos_y: 1713,
    scale: 5.0,
    rotate: 0,
    zoom: 0,
    bombSites: Object.freeze({
      A: Object.freeze({ x: -465, y: -2178 }),
      B: Object.freeze({ x: -2052, y: 279 }),
    }),
    callouts: Object.freeze([
      Object.freeze({ name: 'BombsiteA', zh: 'A 点', x: -465, y: -2127, radius: 425 }),
      Object.freeze({ name: 'BombsiteB', zh: 'B 点', x: -2050, y: 278, radius: 400 }),
      Object.freeze({ name: 'CTSpawn', zh: 'CT 出生点', x: -1755, y: -1812, radius: 375 }),
      Object.freeze({ name: 'TSpawn', zh: 'T 出生点', x: 1195, y: -137, radius: 375 }),
      Object.freeze({ name: 'Middle', zh: '中路', x: -530, y: -512, radius: 375 }),
      Object.freeze({ name: 'TopofMid', zh: '中路尽头', x: 370, y: -512, radius: 325 }),
      Object.freeze({ name: 'Connector', zh: '连接通道', x: -655, y: -1062, radius: 290 }),
      Object.freeze({ name: 'Window', zh: '中路窗台', x: -1205, y: -562, radius: 260 }),
      Object.freeze({ name: 'Jungle', zh: '丛林', x: -1030, y: -1337, radius: 290 }),
      Object.freeze({ name: 'Catwalk', zh: '猫道', x: -1330, y: 288, radius: 350 }),
      Object.freeze({ name: 'Apartments', zh: 'B 二楼', x: -1230, y: 838, radius: 425 }),
      Object.freeze({ name: 'Market', zh: '超市', x: -2055, y: -362, radius: 325 }),
      Object.freeze({ name: 'Palace', zh: '宫殿', x: 545, y: -2087, radius: 400 }),
      Object.freeze({ name: 'ARamp', zh: 'A 坡', x: 95, y: -1662, radius: 325 }),
      Object.freeze({ name: 'TApps', zh: '宫殿通道', x: 1095, y: -1212, radius: 325 }),
      Object.freeze({ name: 'BackAlley', zh: 'B 后巷', x: -105, y: 838, radius: 325 }),
    ]),
    accentColor: '#e09f3e',
  }),
  de_dust2: Object.freeze({
    name: 'de_dust2',
    displayName: 'Dust II',
    pos_x: -2476,
    pos_y: 3239,
    scale: 4.4,
    rotate: 1,
    zoom: 1.1,
    bombSites: Object.freeze({
      A: Object.freeze({ x: 1126, y: 2566 }),
      B: Object.freeze({ x: -1580, y: 2550 }),
    }),
    callouts: Object.freeze([
      Object.freeze({ name: 'BombsiteA', zh: 'A 点', x: 1128, y: 2557, radius: 352 }),
      Object.freeze({ name: 'BombsiteB', zh: 'B 点', x: -1578, y: 2557, radius: 352 }),
      Object.freeze({ name: 'CTSpawn', zh: 'CT 出生点', x: 340, y: 2315, radius: 330 }),
      Object.freeze({ name: 'TSpawn', zh: 'T 出生点', x: -716, y: -765, radius: 374 }),
      Object.freeze({ name: 'Middle', zh: '中路', x: -342, y: 1193, radius: 330 }),
      Object.freeze({ name: 'MidDoors', zh: '中门', x: -408, y: 1655, radius: 255 }),
      Object.freeze({ name: 'Catwalk', zh: '小道', x: 274, y: 1787, radius: 299 }),
      Object.freeze({ name: 'LongA', zh: 'A 大', x: 1418, y: 1281, radius: 374 }),
      Object.freeze({ name: 'Pit', zh: '大坑', x: 1462, y: 313, radius: 317 }),
      Object.freeze({ name: 'LongDoors', zh: 'A 大门', x: 714, y: 687, radius: 286 }),
      Object.freeze({ name: 'UpperTunnel', zh: '上隧道', x: -1948, y: 1281, radius: 330 }),
      Object.freeze({ name: 'LowerTunnel', zh: '下隧道', x: -1178, y: 1281, radius: 286 }),
      Object.freeze({ name: 'BDoors', zh: 'B 门', x: -1288, y: 2381, radius: 255 }),
      Object.freeze({ name: 'CTMid', zh: 'CT 中路', x: -562, y: 2249, radius: 286 }),
      Object.freeze({ name: 'ARamp', zh: 'A 坡', x: 802, y: 2227, radius: 264 }),
      Object.freeze({ name: 'OutsideTunnels', zh: 'B 外', x: -1794, y: 203, radius: 343 }),
    ]),
    accentColor: '#d4a373',
  }),
  de_inferno: Object.freeze({
    name: 'de_inferno',
    displayName: 'Inferno',
    pos_x: -2087,
    pos_y: 3870,
    scale: 4.9,
    bombSites: Object.freeze({
      A: Object.freeze({ x: 1978, y: 408 }),
      B: Object.freeze({ x: 372, y: 2766 }),
    }),
    callouts: Object.freeze([
      Object.freeze({ name: 'BombsiteA', zh: 'A 点', x: 1970, y: 415, radius: 402 }),
      Object.freeze({ name: 'BombsiteB', zh: 'B 点', x: 373, y: 2768, radius: 402 }),
      Object.freeze({ name: 'CTSpawn', zh: 'CT 出生点', x: 2348, y: 2131, radius: 353 }),
      Object.freeze({ name: 'TSpawn', zh: 'T 出生点', x: -1572, y: 317, radius: 368 }),
      Object.freeze({ name: 'Banana', zh: '香蕉道', x: 192, y: 1616, radius: 402 }),
      Object.freeze({ name: 'Middle', zh: '中路', x: 241, y: 464, radius: 368 }),
      Object.freeze({ name: 'SecondMid', zh: '二中', x: 1515, y: -270, radius: 368 }),
      Object.freeze({ name: 'TopofMid', zh: '中路尽头', x: 902, y: 464, radius: 319 }),
      Object.freeze({ name: 'Apartments', zh: 'A 二楼', x: 1637, y: 97, radius: 319 }),
      Object.freeze({ name: 'Arch', zh: '拱门', x: 1760, y: 1347, radius: 353 }),
      Object.freeze({ name: 'Library', zh: '图书馆', x: 2299, y: 1494, radius: 319 }),
      Object.freeze({ name: 'Boiler', zh: '锅炉房', x: 1123, y: 562, radius: 270 }),
      Object.freeze({ name: 'Pit', zh: '大坑', x: 2348, y: 219, radius: 294 }),
      Object.freeze({ name: 'Ruins', zh: '棺材', x: 878, y: 3233, radius: 353 }),
      Object.freeze({ name: 'TRamp', zh: 'T 坡', x: -494, y: 464, radius: 319 }),
      Object.freeze({ name: 'Construction', zh: 'B 警通', x: 1098, y: 2768, radius: 333 }),
    ]),
    accentColor: '#e76f51',
  }),
  de_ancient: Object.freeze({
    name: 'de_ancient',
    displayName: 'Ancient',
    pos_x: -2953,
    pos_y: 2164,
    scale: 5.0,
    rotate: 0,
    zoom: 0,
    bombSites: Object.freeze({
      A: Object.freeze({ x: -1227, y: 713, z: 56 }),
      B: Object.freeze({ x: 798, y: 4, z: 131 }),
    }),
    callouts: Object.freeze([
      Object.freeze({ name: 'CTSpawn', zh: 'CT 出生点', x: -389, y: 1587, z: 35, radius: 440 }),
      Object.freeze({ name: 'TSpawn', zh: 'T 出生点', x: -470, y: -2203, z: -162, radius: 320 }),
      Object.freeze({ name: 'BombsiteA', zh: 'A 点', x: -1524, y: 873, z: 68, radius: 480 }),
      Object.freeze({ name: 'BombsiteB', zh: 'B 点', x: 906, y: 93, z: 130, radius: 440 }),
      Object.freeze({ name: 'Alley', zh: 'CT 长廊', x: 627, y: 759, z: 111, radius: 460 }),
      Object.freeze({ name: 'Middle', zh: '中路', x: -575, y: -454, z: 66, radius: 420 }),
      Object.freeze({ name: 'TopofMid', zh: '中路上端', x: -531, y: 154, z: 155, radius: 220 }),
      Object.freeze({ name: 'Outside', zh: '外场', x: -1263, y: -1127, z: 4, radius: 460 }),
      Object.freeze({ name: 'SideEntrance', zh: '小黑屋', x: 427, y: -135, z: 166, radius: 380 }),
      Object.freeze({ name: 'House', zh: '红屋', x: -384, y: 633, z: 126, radius: 320 }),
      Object.freeze({ name: 'SideHall', zh: '甜甜圈', x: -1346, y: -64, z: 103, radius: 310 }),
      Object.freeze({ name: 'TSideLower', zh: 'T 下层', x: 944, y: -717, z: 59, radius: 290 }),
      Object.freeze({ name: 'MainHall', zh: 'A 大厅', x: -1995, y: -103, z: 77, radius: 390 }),
      Object.freeze({ name: 'TSideUpper', zh: 'T 上层', x: 200, y: -790, z: 148, radius: 320 }),
      Object.freeze({ name: 'Ramp', zh: 'B 坡', x: 1281, y: -526, z: 45, radius: 240 }),
      Object.freeze({ name: 'Ruins', zh: '遗迹', x: 939, y: -1247, z: 0, radius: 340 }),
      Object.freeze({ name: 'Tunnel', zh: '隧道', x: 153, y: -1833, z: -159, radius: 280 }),
      Object.freeze({ name: 'Water', zh: '水池', x: 603, y: -1726, z: -113, radius: 240 }),
    ]),
    accentColor: '#52b788',
  }),
  de_anubis: Object.freeze({
    name: 'de_anubis',
    displayName: 'Anubis',
    pos_x: -2796,
    pos_y: 3328,
    scale: 5.22,
    bombSites: Object.freeze({
      A: Object.freeze({ x: 962, y: 1501 }),
      B: Object.freeze({ x: -1282, y: 614 }),
    }),
    callouts: Object.freeze([
      Object.freeze({ name: 'BombsiteA', zh: 'A 点', x: 1171, y: 1814, radius: 428 }),
      Object.freeze({ name: 'BombsiteB', zh: 'B 点', x: -1021, y: 666, radius: 418 }),
      Object.freeze({ name: 'CTSpawn', zh: 'CT 出生点', x: -499, y: 2336, radius: 428 }),
      Object.freeze({ name: 'TSpawn', zh: 'T 出生点', x: -264, y: -1474, radius: 428 }),
      Object.freeze({ name: 'Middle', zh: '中路', x: 179, y: 927, radius: 392 }),
      Object.freeze({ name: 'Canal', zh: '运河', x: 806, y: 300, radius: 407 }),
      Object.freeze({ name: 'Water', zh: '水下', x: 75, y: 222, radius: 324 }),
      Object.freeze({ name: 'AMain', zh: 'A 大', x: 1406, y: 118, radius: 376 }),
      Object.freeze({ name: 'BMain', zh: 'B 大', x: -1569, y: -65, radius: 376 }),
      Object.freeze({ name: 'Connector', zh: '小黑屋', x: -525, y: 222, radius: 324 }),
      Object.freeze({ name: 'Bridge', zh: '桥', x: -55, y: -378, radius: 355 }),
      Object.freeze({ name: 'Ruins', zh: '遗迹', x: -1126, y: -744, radius: 355 }),
      Object.freeze({ name: 'Temple', zh: '神庙', x: -369, y: 1240, radius: 355 }),
      Object.freeze({ name: 'Heaven', zh: 'A 连接', x: 728, y: 1371, radius: 313 }),
      Object.freeze({ name: 'Alley', zh: 'B 后巷', x: -891, y: 1684, radius: 339 }),
      Object.freeze({ name: 'Outside', zh: 'A 外水道', x: 310, y: 2467, radius: 339 }),
    ]),
    accentColor: '#f4a261',
  }),
  de_nuke: Object.freeze({
    name: 'de_nuke',
    displayName: 'Nuke',
    pos_x: -3453,
    pos_y: 2887,
    scale: 7.0,
    lowerAltitude: -495,
    bombSites: Object.freeze({
      A: Object.freeze({ x: 817, y: -893, z: -416, level: 'upper' }),
      B: Object.freeze({ x: 677, y: -963, z: -767, level: 'lower' }),
    }),
    callouts: Object.freeze([
      Object.freeze({ name: 'BombsiteA', zh: 'A 点', x: 677, y: -718, z: -416, level: 'upper', radius: 455 }),
      Object.freeze({ name: 'CTSpawn', zh: 'CT 出生点', x: 2392, y: -438, z: -416, level: 'upper', radius: 490 }),
      Object.freeze({ name: 'TSpawn', zh: 'T 出生点', x: -1948, y: -1068, z: -416, level: 'upper', radius: 490 }),
      Object.freeze({ name: 'Outside', zh: '外场', x: 327, y: -1873, z: -416, level: 'upper', radius: 504 }),
      Object.freeze({ name: 'Secret', zh: '密道', x: 1482, y: -2048, z: -416, level: 'upper', radius: 385 }),
      Object.freeze({ name: 'Ramp', zh: '铁板', x: 572, y: 367, z: -416, level: 'upper', radius: 455 }),
      Object.freeze({ name: 'Heaven', zh: '天台', x: 1202, y: -368, z: -320, level: 'upper', radius: 315 }),
      Object.freeze({ name: 'Hut', zh: '黄房', x: 362, y: -928, z: -416, level: 'upper', radius: 294 }),
      Object.freeze({ name: 'Lobby', zh: '大厅', x: -58, y: -893, z: -416, level: 'upper', radius: 364 }),
      Object.freeze({ name: 'Squeaky', zh: '铁门', x: 187, y: -298, z: -416, level: 'upper', radius: 294 }),
      Object.freeze({ name: 'Radio', zh: '电台', x: -58, y: -368, z: -416, level: 'upper', radius: 294 }),
      Object.freeze({ name: 'Garage', zh: '车库', x: 1657, y: -1418, z: -416, level: 'upper', radius: 385 }),
      Object.freeze({ name: 'Silo', zh: '筒仓', x: -23, y: -1663, z: -320, level: 'upper', radius: 315 }),
      Object.freeze({ name: 'BombsiteB', zh: 'B 点', x: 677, y: -858, z: -767, level: 'lower', radius: 504 }),
      Object.freeze({ name: 'Ramp', zh: '下层铁板', x: 642, y: 332, z: -700, level: 'lower', radius: 434 }),
      Object.freeze({ name: 'Vents', zh: '通风管', x: 327, y: -1418, z: -700, level: 'lower', radius: 336 }),
      Object.freeze({ name: 'Secret', zh: '密道下层', x: 1237, y: -1698, z: -700, level: 'lower', radius: 385 }),
      Object.freeze({ name: 'Tunnel', zh: '地下通道', x: 1237, y: -928, z: -767, level: 'lower', radius: 364 }),
    ]),
    accentColor: '#4ea8de',
  }),
  de_vertigo: Object.freeze({
    name: 'de_vertigo',
    displayName: 'Vertigo',
    pos_x: -3168,
    pos_y: 1762,
    scale: 4.0,
    lowerAltitude: 11700,
    bombSites: Object.freeze({
      A: Object.freeze({ x: -408, y: -1078, z: 11776, level: 'upper' }),
      B: Object.freeze({ x: -2168, y: 522, z: 11776, level: 'upper' }),
    }),
    callouts: Object.freeze([
      Object.freeze({ name: 'BombsiteA', zh: 'A 点', x: -288, y: -638, z: 11776, level: 'upper', radius: 328 }),
      Object.freeze({ name: 'BombsiteB', zh: 'B 点', x: -2268, y: 802, z: 11776, level: 'upper', radius: 328 }),
      Object.freeze({ name: 'CTSpawn', zh: 'CT 出生点', x: -908, y: 782, z: 11776, level: 'upper', radius: 312 }),
      Object.freeze({ name: 'Middle', zh: '中路', x: -1448, y: 442, z: 11776, level: 'upper', radius: 300 }),
      Object.freeze({ name: 'ARamp', zh: 'A 坡', x: -868, y: -1038, z: 11776, level: 'upper', radius: 300 }),
      Object.freeze({ name: 'ShortA', zh: 'A 小', x: -388, y: -1078, z: 11776, level: 'upper', radius: 260 }),
      Object.freeze({ name: 'Elevator', zh: '电梯房', x: -748, y: -298, z: 11776, level: 'upper', radius: 272 }),
      Object.freeze({ name: 'BStairs', zh: 'B 楼梯', x: -2348, y: 42, z: 11776, level: 'upper', radius: 272 }),
      Object.freeze({ name: 'Catwalk', zh: 'B 走廊', x: -1728, y: -58, z: 11776, level: 'upper', radius: 288 }),
      Object.freeze({ name: 'Scaffolding', zh: '脚手架', x: -128, y: -478, z: 11776, level: 'upper', radius: 232 }),
      Object.freeze({ name: 'TSpawn', zh: 'T 出生点', x: -1588, y: -1218, z: 11520, level: 'lower', radius: 340 }),
      Object.freeze({ name: 'Middle', zh: '下层中路', x: -1428, y: -218, z: 11580, level: 'lower', radius: 300 }),
      Object.freeze({ name: 'BStairs', zh: 'B 坡下层', x: -2348, y: 22, z: 11580, level: 'lower', radius: 260 }),
      Object.freeze({ name: 'Ladder', zh: '梯子房', x: -1528, y: -578, z: 11580, level: 'lower', radius: 240 }),
    ]),
    accentColor: '#90e0ef',
  }),
  de_overpass: Object.freeze({
    name: 'de_overpass',
    displayName: 'Overpass',
    pos_x: -4831,
    pos_y: 1781,
    scale: 5.2,
    rotate: 0,
    zoom: 0,
    bombSites: Object.freeze({
      A: Object.freeze({ x: -2231, y: 689 }),
      B: Object.freeze({ x: -1035, y: 273 }),
    }),
    callouts: Object.freeze([
      Object.freeze({ name: 'BombsiteA', zh: 'A 点', x: -2231, y: 689, radius: 442 }),
      Object.freeze({ name: 'BombsiteB', zh: 'B 点', x: -1061, y: 91, radius: 426 }),
      Object.freeze({ name: 'CTSpawn', zh: 'CT 出生点', x: -2153, y: 1183, radius: 364 }),
      Object.freeze({ name: 'TSpawn', zh: 'T 出生点', x: -1399, y: -3003, radius: 406 }),
      Object.freeze({ name: 'LongA', zh: 'A 大', x: -3661, y: -715, radius: 426 }),
      Object.freeze({ name: 'Fountain', zh: '喷泉', x: -2543, y: -1989, radius: 416 }),
      Object.freeze({ name: 'Bathrooms', zh: '卫生间', x: -3011, y: -1235, radius: 354 }),
      Object.freeze({ name: 'Playground', zh: '游乐场', x: -2673, y: -2613, radius: 374 }),
      Object.freeze({ name: 'Connector', zh: '连接通道', x: -1945, y: -1183, radius: 322 }),
      Object.freeze({ name: 'Monster', zh: '工地下水道', x: -437, y: -1131, radius: 390 }),
      Object.freeze({ name: 'Canal', zh: '运河', x: -905, y: -2145, radius: 390 }),
      Object.freeze({ name: 'ShortB', zh: 'B 短', x: -1529, y: -715, radius: 354 }),
      Object.freeze({ name: 'Heaven', zh: 'B 天台', x: -1893, y: 377, radius: 312 }),
      Object.freeze({ name: 'Middle', zh: '中路', x: -2517, y: -403, radius: 354 }),
      Object.freeze({ name: 'Truck', zh: '卡车', x: -2647, y: 559, radius: 302 }),
    ]),
    accentColor: '#8ecae6',
  }),
  de_train: Object.freeze({
    name: 'de_train',
    displayName: 'Train',
    pos_x: -2308,
    pos_y: 2078,
    scale: 4.082077,
    lowerAltitude: -50,
    bombSites: Object.freeze({
      A: Object.freeze({ x: 19, y: 241, z: -128, level: 'upper' }),
      B: Object.freeze({ x: -308, y: -943, z: -128, level: 'lower' }),
    }),
    callouts: Object.freeze([
      Object.freeze({ name: 'BombsiteA', zh: 'A 点', x: 39, y: 261, radius: 347 }),
      Object.freeze({ name: 'BombsiteB', zh: 'B 点', x: 80, y: -1249, radius: 359 }),
      Object.freeze({ name: 'CTSpawn', zh: 'CT 出生点', x: 1345, y: -1065, radius: 306 }),
      Object.freeze({ name: 'TSpawn', zh: 'T 出生点', x: -1818, y: 1364, radius: 335 }),
      Object.freeze({ name: 'Alley', zh: '外廊', x: -185, y: 1547, radius: 335 }),
      Object.freeze({ name: 'Outside', zh: '绿通口', x: 978, y: 1057, radius: 294 }),
      Object.freeze({ name: 'Ivy', zh: '绿通', x: 1448, y: 302, radius: 306 }),
      Object.freeze({ name: 'AMain', zh: 'A 大', x: -798, y: 629, radius: 294 }),
      Object.freeze({ name: 'Popdog', zh: '狗洞', x: -655, y: 17, radius: 253 }),
      Object.freeze({ name: 'Connector', zh: 'Z 连接', x: 284, y: -473, radius: 278 }),
      Object.freeze({ name: 'BMain', zh: 'B 大', x: -920, y: -882, radius: 306 }),
      Object.freeze({ name: 'Electric', zh: '电箱', x: 468, y: 384, radius: 237 }),
      Object.freeze({ name: 'Yard', zh: 'A 外', x: 345, y: -65, radius: 265 }),
      Object.freeze({ name: 'Hell', zh: 'B 连接', x: 1101, y: -147, radius: 278 }),
      Object.freeze({ name: 'Showers', zh: '淋浴房', x: -1165, y: -473, radius: 265 }),
    ]),
    accentColor: '#adb5bd',
  }),
});

/** List of all built-in competitive map identifiers. */
export const SUPPORTED_MAPS = Object.freeze(Object.keys(MAP_METADATA));

/**
 * Normalize a raw CS2 map name (strips workshop paths, directories, `.bsp` suffix, and case).
 * @param {string | null | undefined} mapName
 * @returns {string}
 */
export function normalizeMapName(mapName) {
  if (typeof mapName !== 'string') return '';
  let value = mapName.trim().toLowerCase().replace(/\\/g, '/');
  if (!value) return '';
  // Strip workshop/<id>/<map> or maps/<map>.bsp prefixes
  const slashIdx = value.lastIndexOf('/');
  if (slashIdx >= 0) {
    value = value.slice(slashIdx + 1);
  }
  value = value.replace(/\.(bsp|vpk|dem)$/i, '');
  value = value.replace(/[^a-z0-9_-]/g, '');
  return value;
}

/**
 * Format an unknown map name into a clean display label.
 * @param {string} mapName
 * @returns {string}
 */
function formatDisplayName(mapName) {
  if (!mapName) return 'Unknown Map';
  const stripped = mapName.replace(/^(de|cs|ar|gd|dz)_/, '');
  return stripped
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/**
 * Retrieve map metadata for a CS2 map name, returning safe fallback metadata for unknown or workshop maps.
 * @param {string | null | undefined} mapName
 * @returns {Cs2MapMeta}
 */
export function getMapMeta(mapName) {
  const normalized = normalizeMapName(mapName);
  if (normalized && Object.prototype.hasOwnProperty.call(MAP_METADATA, normalized)) {
    return MAP_METADATA[normalized];
  }
  const prefixed = normalized ? `de_${normalized}` : '';
  if (prefixed && Object.prototype.hasOwnProperty.call(MAP_METADATA, prefixed)) {
    return MAP_METADATA[prefixed];
  }
  const fallbackName = normalized || 'unknown';
  return {
    name: fallbackName,
    displayName: formatDisplayName(fallbackName),
    pos_x: -3000,
    pos_y: 3000,
    scale: 6.0,
    bombSites: {
      A: { x: -600, y: 600 },
      B: { x: 600, y: -600 },
    },
    accentColor: '#6c7a89',
    isFallback: true,
  };
}

/**
 * Convert Source 2 3D world coordinates into 2D pixel coordinates on a square radar canvas.
 * Properly classifies `'upper'` vs `'lower'` layers for multi-level maps (`de_nuke`, `de_vertigo`, `de_train`).
 *
 * @param {number} x World X coordinate.
 * @param {number} y World Y coordinate.
 * @param {number} z World Z coordinate (altitude).
 * @param {Cs2MapMeta | string | null | undefined} mapMeta Map metadata object (or map name).
 * @param {number} [canvasSize=1024] Target square canvas width/height in pixels.
 * @returns {{ px: number, py: number, level: 'upper' | 'lower' }}
 */
export function worldToRadar(x, y, z, mapMeta, canvasSize = 1024) {
  const meta =
    mapMeta && typeof mapMeta === 'object' && Number.isFinite(mapMeta.pos_x) && Number.isFinite(mapMeta.pos_y) && Number.isFinite(mapMeta.scale) && mapMeta.scale !== 0
      ? mapMeta
      : getMapMeta(typeof mapMeta === 'string' ? mapMeta : mapMeta?.name);

  const size = Number.isFinite(canvasSize) && canvasSize > 0 ? canvasSize : 1024;
  const ratio = size / 1024;
  const wx = Number(x);
  const wy = Number(y);
  const wz = Number(z);

  const px = Number.isFinite(wx) ? ((wx - meta.pos_x) / meta.scale) * ratio : size / 2;
  const py = Number.isFinite(wy) ? ((meta.pos_y - wy) / meta.scale) * ratio : size / 2;

  const hasSplit = typeof meta.lowerAltitude === 'number' && Number.isFinite(meta.lowerAltitude);
  const level = hasSplit && Number.isFinite(wz) && wz < meta.lowerAltitude ? 'lower' : 'upper';

  return { px, py, level };
}

/**
 * Return the first existing file path from a list of candidates.
 * @param {string[]} candidates
 * @returns {string | null}
 */
function firstExistingFile(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return path.resolve(candidate);
    } catch {
      // Missing or inaccessible file — continue checking next candidate.
    }
  }
  return null;
}

/**
 * Resolve local radar PNG files (`<map>.png` and optional `<map>_lower.png`) for a CS2 map.
 * Checks `<workspaceRoot>/tools-bin/radars/` first, then optional `<cs2Dir>/game/csgo/panorama/images/overheadmaps/`.
 *
 * @param {string | null | undefined} mapName
 * @param {{ workspaceRoot?: string, cs2Dir?: string | null }} [options]
 * @returns {{ path: string | null, lowerPath?: string, hasImage: boolean }}
 */
export function resolveRadarImage(mapName, { workspaceRoot = process.cwd(), cs2Dir = null } = {}) {
  const meta = getMapMeta(mapName);
  const key = meta.name;
  if (!key || key === 'unknown') {
    return { path: null, hasImage: false };
  }

  const localRadarsDir = path.join(workspaceRoot, 'tools-bin', 'radars');
  const upperCandidates = [
    path.join(localRadarsDir, `${key}.png`),
    path.join(localRadarsDir, `${key}_radar_psd.png`),
    path.join(localRadarsDir, `${key}_radar.png`),
  ];
  const lowerCandidates = [
    path.join(localRadarsDir, `${key}_lower.png`),
    path.join(localRadarsDir, `${key}_lower_radar_psd.png`),
    path.join(localRadarsDir, `${key}_lower_radar.png`),
  ];

  if (cs2Dir && typeof cs2Dir === 'string') {
    const overheadDir = path.join(cs2Dir, 'game', 'csgo', 'panorama', 'images', 'overheadmaps');
    upperCandidates.push(
      path.join(overheadDir, `${key}_radar_psd.png`),
      path.join(overheadDir, `${key}_radar.png`),
      path.join(overheadDir, `${key}.png`),
    );
    lowerCandidates.push(
      path.join(overheadDir, `${key}_lower_radar_psd.png`),
      path.join(overheadDir, `${key}_lower_radar.png`),
      path.join(overheadDir, `${key}_lower.png`),
    );
  }

  const upperPath = firstExistingFile(upperCandidates);
  const lowerPath = firstExistingFile(lowerCandidates);

  if (!upperPath) {
    return { path: null, hasImage: false };
  }
  return lowerPath
    ? { path: upperPath, lowerPath, hasImage: true }
    : { path: upperPath, hasImage: true };
}

const BOMBSITE_FALLBACK_RADIUS = 420;

/**
 * Normalized lookup table mapping CS2 `last_place_name` tokens to concise Chinese labels.
 * Keys are lowercased with whitespace, underscores, and hyphens removed.
 * @type {Readonly<Record<string, string>>}
 */
const PLACE_NAME_ZH = Object.freeze({
  bombsitea: 'A 点',
  asite: 'A 点',
  sitea: 'A 点',
  bombsiteb: 'B 点',
  bsite: 'B 点',
  siteb: 'B 点',
  ctspawn: 'CT 出生点',
  tspawn: 'T 出生点',
  mid: '中路',
  middle: '中路',
  topofmid: '中路上端',
  topmid: '中路上端',
  secondmid: '二中',
  altmid: '二中',
  ctmid: 'CT 中路',
  middoors: '中门',
  banana: '香蕉道',
  apartments: '二楼公寓',
  apps: '二楼公寓',
  tapps: '宫殿通道',
  tapartments: '宫殿通道',
  palace: '宫殿',
  palaceinterior: '宫殿',
  palacealley: '宫殿',
  connector: '连接通道',
  zconnector: 'Z 连接',
  ramp: '坡道',
  aramp: 'A 坡',
  bramp: 'B 坡',
  tramp: 'T 坡',
  heaven: '天台',
  hell: '天台下',
  pit: '大坑',
  longdoors: 'A 大门',
  longa: 'A 大',
  along: 'A 大',
  bdoors: 'B 门',
  catwalk: '猫道',
  short: 'A 小道',
  shorta: 'A 小道',
  shortb: 'B 小道',
  uppertunnel: '上隧道',
  uppertunnels: '上隧道',
  lowertunnel: '下隧道',
  lowertunnels: '下隧道',
  outsidetunnels: 'B 外',
  outsidetunnel: 'B 外',
  outsidelong: 'A 大外',
  cave: '小黑屋',
  donut: '甜甜圈',
  temple: '神庙',
  jaguar: '捷豹道',
  alley: 'CT 长廊',
  backalley: '后巷',
  elbow: '拐角',
  main: '主通道',
  amain: 'A 大',
  bmain: 'B 大',
  mainhall: 'A 大厅',
  sidehall: '甜甜圈',
  sideentrance: '小黑屋',
  house: '红屋',
  outside: '外场',
  tsidelower: 'T 下层',
  tsideupper: 'T 上层',
  ruins: '遗迹',
  tunnel: '隧道',
  tunnels: '隧道',
  water: '水池',
  window: '中路窗台',
  snipersnest: '中路窗台',
  sniper: '中路窗台',
  jungle: '丛林',
  market: '超市',
  shop: '超市',
  kitchen: '超市',
  underpass: '下水道',
  stairs: '楼梯',
  bstairs: 'B 楼梯',
  tetris: '俄罗斯方块',
  ticket: '售票亭',
  ticketbooth: '售票亭',
  arch: '拱门',
  library: '图书馆',
  boiler: '锅炉房',
  construction: '建筑工地',
  church: '棺材',
  coffins: '棺材',
  canal: '运河',
  canals: '运河',
  bridge: '桥',
  boat: '船屋',
  boathouse: '船屋',
  fountain: '喷泉',
  park: '喷泉',
  bathrooms: '卫生间',
  restrooms: '卫生间',
  toilets: '卫生间',
  playground: '游乐场',
  party: '游乐场',
  monster: '工地下水道',
  bank: '银行',
  truck: '卡车',
  secret: '密道',
  hut: '黄房',
  lobby: '大厅',
  squeaky: '铁门',
  radio: '电台',
  garage: '车库',
  yard: '外场',
  silo: '筒仓',
  vent: '通风管',
  vents: '通风管',
  trophy: '奖杯室',
  control: '控制室',
  decon: '控制室',
  elevator: '电梯房',
  scaffold: '脚手架',
  scaffolding: '脚手架',
  sidewalk: '走廊',
  ladder: '梯子房',
  ladderroom: '梯子房',
  ivy: '绿通',
  popdog: '狗洞',
  longdog: '狗洞',
  electric: '电箱',
  ebox: '电箱',
  showers: '淋浴房',
  lowerb: 'B 下层',
  upperb: 'B 上层',
  dumpster: '垃圾箱',
  sandbags: '沙袋',
  goose: '鹅箱',
  dark: '暗道',
  ninja: '忍者位',
  balcony: '阳台',
  roof: '屋顶',
  quad: '四箱',
  default: '默认包点',
});

/**
 * Convert a raw finite-like coordinate input to a number, rejecting `null`, `undefined`, `''`, and booleans.
 * @param {unknown} value
 * @returns {number}
 */
function toFiniteCoord(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return NaN;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : NaN;
}

/**
 * Humanize a CamelCase or snake_case CS2 place name token for display fallback.
 * @param {string} raw
 * @returns {string}
 */
function humanizePlaceName(raw) {
  return raw
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .map((part) => (part === part.toLowerCase() ? part.charAt(0).toUpperCase() + part.slice(1) : part))
    .join(' ');
}

/**
 * Map an official CS2 `last_place_name` token (e.g. `'BombsiteA'`, `'TSideLower'`) to a clean Chinese
 * display string, falling back to a humanized raw token for unknown names or `''` for blank input.
 *
 * @param {string | null | undefined} rawPlaceName
 * @returns {string}
 */
export function formatPlaceName(rawPlaceName) {
  if (typeof rawPlaceName !== 'string') return '';
  const trimmed = rawPlaceName.trim();
  if (!trimmed) return '';
  const lookupKey = trimmed.toLowerCase().replace(/[\s_-]+/g, '');
  if (lookupKey && Object.prototype.hasOwnProperty.call(PLACE_NAME_ZH, lookupKey)) {
    return PLACE_NAME_ZH[lookupKey];
  }
  return humanizePlaceName(trimmed);
}

/**
 * Resolve a player or event position to its competitive CS2 callout label.
 * Priority: non-empty `placeName` -> nearest calibrated `callout` within radius (level-aware)
 * -> nearest `bombSites` anchor within 420 world units -> `null`.
 *
 * @param {Cs2MapMeta | string | null | undefined} mapMeta Map metadata object or map name string.
 * @param {number | null | undefined} x Source 2 world X coordinate.
 * @param {number | null | undefined} y Source 2 world Y coordinate.
 * @param {number | null | undefined} [z] Optional Source 2 world Z coordinate for multi-level maps.
 * @param {string} [placeName=''] Optional CS2 `last_place_name` token from demo data.
 * @returns {ResolvedCallout | null}
 */
export function resolveCallout(mapMeta, x, y, z, placeName = '') {
  const meta =
    mapMeta && typeof mapMeta === 'object' && (Array.isArray(mapMeta.callouts) || mapMeta.bombSites)
      ? mapMeta
      : getMapMeta(typeof mapMeta === 'string' ? mapMeta : mapMeta?.name);

  if (typeof placeName === 'string') {
    const cleanName = placeName.trim().replace(/\s+/g, ' ');
    if (cleanName) {
      const zh = formatPlaceName(cleanName);
      return {
        name: cleanName,
        zh,
        label: zh || cleanName,
        source: 'place_name',
      };
    }
  }

  const wx = toFiniteCoord(x);
  const wy = toFiniteCoord(y);
  if (!Number.isFinite(wx) || !Number.isFinite(wy)) {
    return null;
  }

  const wz = toFiniteCoord(z);
  const hasSplit = typeof meta.lowerAltitude === 'number' && Number.isFinite(meta.lowerAltitude);
  const entityLevel = hasSplit && Number.isFinite(wz)
    ? (wz < meta.lowerAltitude ? 'lower' : 'upper')
    : null;

  if (Array.isArray(meta.callouts) && meta.callouts.length > 0) {
    /** @type {Readonly<MapCalloutAnchor> | null} */
    let best = null;
    let bestDist = Infinity;

    for (const c of meta.callouts) {
      if (!c || !Number.isFinite(c.x) || !Number.isFinite(c.y) || !Number.isFinite(c.radius)) {
        continue;
      }
      if (entityLevel && c.level && c.level !== entityLevel) {
        continue;
      }
      const dist = Math.hypot(wx - c.x, wy - c.y);
      if (dist <= c.radius && dist < bestDist) {
        best = c;
        bestDist = dist;
      }
    }

    if (best) {
      const zh = best.zh || formatPlaceName(best.name);
      return {
        name: best.name,
        zh,
        label: zh || best.name,
        source: 'callout',
      };
    }
  }

  if (meta.bombSites && typeof meta.bombSites === 'object') {
    /** @type {{ name: string, zh: string, dist: number, levelMatch: boolean } | null} */
    let bestSite = null;

    for (const siteKey of /** @type {const} */ (['A', 'B'])) {
      const site = meta.bombSites[siteKey];
      if (!site || !Number.isFinite(site.x) || !Number.isFinite(site.y)) continue;
      const dist = Math.hypot(wx - site.x, wy - site.y);
      if (dist > BOMBSITE_FALLBACK_RADIUS) continue;
      const levelMatch = Boolean(entityLevel && site.level && site.level === entityLevel);
      if (
        !bestSite ||
        (levelMatch && !bestSite.levelMatch) ||
        (levelMatch === bestSite.levelMatch && dist < bestSite.dist)
      ) {
        bestSite = {
          name: siteKey === 'A' ? 'BombsiteA' : 'BombsiteB',
          zh: siteKey === 'A' ? 'A 点' : 'B 点',
          dist,
          levelMatch,
        };
      }
    }

    if (bestSite) {
      return {
        name: bestSite.name,
        zh: bestSite.zh,
        label: bestSite.zh,
        source: 'bombsite',
      };
    }
  }

  return null;
}
