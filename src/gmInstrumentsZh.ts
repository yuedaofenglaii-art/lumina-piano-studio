import type { TrackInstrument } from './types';

export interface InstrumentCategory {
  id: string;
  label: string;
}

export const INSTRUMENT_CATEGORIES: InstrumentCategory[] = [
  { id: 'all', label: '全部' },
  { id: 'piano', label: '钢琴键盘' },
  { id: 'chromatic', label: '钟琴打击' },
  { id: 'organ', label: '风琴手风琴' },
  { id: 'guitar', label: '吉他拨弦' },
  { id: 'bass', label: '贝斯低音' },
  { id: 'strings', label: '弦乐独奏' },
  { id: 'ensemble', label: '合奏合唱' },
  { id: 'brass', label: '铜管号角' },
  { id: 'reed', label: '簧管萨克斯' },
  { id: 'pipe', label: '吹管长笛' },
  { id: 'synth_lead', label: '合成主音' },
  { id: 'synth_pad', label: '合成铺底' },
  { id: 'synth_fx', label: '合成氛围' },
  { id: 'ethnic', label: '民族乐器' },
  { id: 'percussive', label: '打击与音效' },
  { id: 'drums', label: '鼓组套装' },
];

/** Standard General MIDI 0..127 Chinese names */
export const GM_PROGRAM_ZH: readonly string[] = [
  // 0-7 Piano
  '原声大钢琴', '明亮原声钢琴', '电子大钢琴', '酒吧钢琴', '电钢琴 1 (Rhodes)', '电钢琴 2 (FM)', '羽管键琴', '击弦古钢琴',
  // 8-15 Chromatic Percussion
  '钢片琴', '钟琴', '八音盒', '颤音琴', '马林巴琴', '木琴', '管钟', '扬琴',
  // 16-23 Organ
  '拉杆风琴', '敲击风琴', '摇滚风琴', '教堂管风琴', '簧风琴', '手风琴', '口琴', '探戈手风琴',
  // 24-31 Guitar
  '尼龙弦吉他', '钢弦木吉他', '爵士电吉他', '清音电吉他', '闷音电吉他', '过载电吉他', '失真电吉他', '吉他泛音',
  // 32-39 Bass
  '原声贝斯', '指弹电贝斯', '拨片电贝斯', '无品贝斯', '击弦贝斯 1', '击弦贝斯 2', '合成贝斯 1', '合成贝斯 2',
  // 40-47 Strings
  '小提琴', '中提琴', '大提琴', '低音提琴', '弦乐震音', '弦乐拨奏', '管弦竖琴', '定音鼓',
  // 48-55 Ensemble
  '弦乐合奏 1', '慢速弦乐合奏', '合成弦乐 1', '合成弦乐 2', '人声合唱 (Aahs)', '人声吟唱 (Oohs)', '合成人声', '交响打击强奏',
  // 56-63 Brass
  '小号', '长号', '大号', '弱音小号', '圆号', '铜管组', '合成铜管 1', '合成铜管 2',
  // 64-71 Reed
  '高音萨克斯', '中音萨克斯', '次中音萨克斯', '上低音萨克斯', '双簧管', '英国管', '巴松管', '单簧管',
  // 72-79 Pipe
  '短笛', '长笛', '竖笛', '排箫', '吹瓶声', '尺八', '哨笛', '陶笛',
  // 80-87 Synth Lead
  '主音 1 (方波)', '主音 2 (锯齿波)', '主音 3 (汽笛风琴)', '主音 4 (吹管感)', '主音 5 (失真吉他感)', '主音 6 (人声)', '主音 7 (五度叠音)', '主音 8 (贝斯+主音)',
  // 88-95 Synth Pad
  '铺底 1 (新世纪幻想)', '铺底 2 (温暖氛围)', '铺底 3 (复音合成)', '铺底 4 (合唱铺底)', '铺底 5 (弓弦玻璃)', '铺底 6 (金属质感)', '铺底 7 (光环氛围)', '铺底 8 (扫频铺底)',
  // 96-103 Synth Effects
  '音效 1 (冰雨)', '音效 2 (电影原声)', '音效 3 (水晶)', '音效 4 (大气氛围)', '音效 5 (明亮合成)', '音效 6 (哥布林)', '音效 7 (回声水滴)', '音效 8 (科幻星空)',
  // 104-111 Ethnic
  '西塔琴', '班卓琴', '三味线', '日本筝', '卡林巴拇指琴', '风笛', '民族提琴', '唢呐 / 印度双簧笛',
  // 112-119 Percussive
  '叮当铃', '阿哥哥铃', '钢鼓', '木鱼', '太鼓', '旋律嗵鼓', '合成鼓', '反向镲片',
  // 120-127 Sound Effects
  '吉他品丝摩擦音', '呼吸气声', '海浪声', '鸟鸣声', '电话铃声', '直升机声', '掌声', '枪声',
];

/** Exact Chinese translations for GeneralUser GS v1.471 / 1.43 preset names (including extended banks & drumsets) */
const SF2_EXACT_ZH: Record<string, string> = {
  // Capital Tones (Bank 0)
  'Stereo Grand': '立体声大钢琴',
  'Bright Grand': '明亮大钢琴',
  'Electric Grand': '电子大钢琴',
  'Honky-Tonk': '酒吧失谐钢琴',
  'Tine Electric Piano': '音叉电钢琴 (Rhodes)',
  'FM Electric Piano': 'FM 调频电钢琴',
  Harpsichord: '羽管键琴',
  Clavinet: '击弦古钢琴',
  Celeste: '钢片琴',
  Glockenspiel: '铝板钟琴',
  'Music Box': '八音盒',
  Vibraphone: '颤音琴',
  Marimba: '马林巴琴',
  Xylophone: '木琴',
  'Tubular Bells': '管钟',
  Dulcimer: '扬琴',
  'Tonewheel Organ': '音轮风琴',
  'Percussive Organ': '敲击风琴',
  'Rock Organ': '摇滚风琴',
  'Pipe Organ': '教堂管风琴',
  'Reed Organ': '簧风琴',
  Accordian: '手风琴',
  Accordion: '手风琴',
  Harmonica: '口琴',
  Bandoneon: '班多钮手风琴',
  'Nylon Guitar': '尼龙弦古典吉他',
  'Steel Guitar': '钢弦民谣吉他',
  'Jazz Guitar': '爵士电吉他',
  'Clean Guitar': '清音电吉他',
  'Muted Guitar': '闷音电吉他',
  'Overdrive Guitar': '过载电吉他',
  'Distortion Guitar': '失真电吉他',
  'Guitar Harmonics': '吉他泛音',
  'Acoustic Bass': '原声立式贝斯',
  'Finger Bass': '指弹电贝斯',
  'Pick Bass': '拨片电贝斯',
  'Fretless Bass': '无品贝斯',
  'Slap Bass 1': '击弦贝斯 1',
  'Slap Bass 2': '击弦贝斯 2',
  'Synth Bass 1': '合成贝斯 1',
  'Synth Bass 2': '合成贝斯 2',
  Violin: '小提琴',
  Viola: '中提琴',
  Cello: '大提琴',
  'Double Bass': '低音提琴',
  'St. Trem. Strings': '立体声震音弦乐',
  'Pizzicato Strings': '弦乐拨奏',
  'Orchestral Harp': '管弦音乐厅竖琴',
  Timpani: '定音鼓',
  'St. Strings Fast': '立体声快速弦乐合奏',
  'St. Strings Slow': '立体声慢速弦乐合奏',
  Strings: '温暖弦乐合奏',
  'Synth Strings 1': '合成弦乐 1',
  'Synth Strings 2': '合成弦乐 2',
  'Concert Choir': '音乐厅人声合唱',
  'Voice Oohs': '人声吟唱 (Oohs)',
  'Synth Voice': '合成人声',
  'Orchestra Hit': '交响强奏重击',
  Trumpet: '小号',
  Trombone: '长号',
  Tuba: '大号',
  'Muted Trumpet': '弱音小号',
  'French Horns': '圆号合奏',
  'Brass Section': '铜管合奏组',
  'Synth Brass 1': '合成铜管 1',
  'Synth Brass 2': '合成铜管 2',
  'Soprano Sax': '高音萨克斯',
  'Alto Sax': '中音萨克斯',
  'Tenor Sax': '次中音萨克斯',
  'Baritone Sax': '上低音萨克斯',
  Oboe: '双簧管',
  'English Horn': '英国管',
  Bassoon: '巴松管',
  Clarinet: '单簧管',
  Piccolo: '短笛',
  Flute: '长笛',
  Recorder: '竖笛',
  'Pan Flute': '排箫',
  'Bottle Blow': '吹瓶笛声',
  Shakuhachi: '尺八',
  'Irish Tin Whistle': '爱尔兰锡哨',
  Ocarina: '陶笛',
  'Square Lead': '方波主音',
  'Saw Lead': '锯齿波主音',
  'Synth Calliope': '合成汽笛主音',
  'Chiffer Lead': '吹管感合成主音',
  Charang: '沙哑电吉他主音',
  'Solo Vox': '独唱合成人声',
  '5th Saw Wave': '五度锯齿波主音',
  'Bass & Lead': '贝斯与主音叠加',
  Fantasia: '幻想新世纪铺底',
  'Warm Pad': '温暖合成铺底',
  Polysynth: '复音合成铺底',
  'Space Voice': '太空合唱铺底',
  'Bowed Glass': '弓弦玻璃铺底',
  'Metal Pad': '金属质感铺底',
  'Halo Pad': '光环氛围铺底',
  'Sweep Pad': '扫频动态铺底',
  'Ice Rain': '冰雨晶莹音效',
  Soundtrack: '电影原声铺底',
  Crystal: '水晶铃音',
  Atmosphere: '大气氛围合成',
  Brightness: '明亮泛音合成',
  Goblin: '幽暗哥布林氛围',
  'Echo Drops': '回声水滴',
  'Star Theme': '星空主题音效',
  Sitar: '印度西塔琴',
  Banjo: '班卓琴',
  Shamisen: '日本三味线',
  Koto: '日本古筝',
  Kalimba: '卡林巴拇指琴',
  Bagpipes: '苏格兰风笛',
  Fiddle: '乡村民族提琴',
  Shenai: '唢呐 / 印度双簧笛',
  'Tinker Bell': '叮当小铃',
  Agogo: '阿哥哥双铃',
  'Steel Drums': '加勒比钢鼓',
  'Wood Block': '木鱼 / 响木',
  'Taiko Drum': '日本太鼓',
  'Melodic Tom': '旋律嗵鼓',
  'Synth Drum': '合成电子鼓',
  'Reverse Cymbal': '反向渐强镲片',
  'Fret Noise': '吉他擦弦品噪',
  'Breath Noise': '长笛呼吸气声',
  Seashore: '海浪涛声',
  Birds: '林间鸟鸣',
  'Telephone 1': '老式电话铃 1',
  Helicopter: '直升机螺旋桨',
  Applause: '观众掌声',
  'Gun Shot': '枪声',

  // GeneralUser GS Extended Banks (Bank 1..16)
  'Synth Bass 101': 'SH-101 模拟合成贝斯',
  'Mono Strings Trem': '单声道震音弦乐',
  'Mono Strings Fast': '单声道快速弦乐',
  'Mono Strings Slow': '单声道慢速弦乐',
  'Concert Choir Mono': '单声道音乐厅合唱',
  'Trombone 2': '长号 2',
  'Solo French Horn': '独奏圆号',
  'Brass Section Mono': '单声道铜管合奏',
  'Square Wave': '纯方波合成',
  'Saw Wave': '纯锯齿波合成',
  'Synth Mallet': '合成木琴敲击',
  'Cut Noise': '吉他切弦噪',
  'Fl. Key Click': '长笛按键声',
  Rain: '雨声',
  Dog: '犬吠声',
  'Telephone 2': '电话铃 2',
  'Car-Engine': '汽车引擎声',
  Laughing: '笑声',
  'Machine Gun': '机枪连射声',
  'St Strings 2 Trem': '立体声震音弦乐 2',
  'St Strings 2 Fast': '立体声快速弦乐 2',
  'St Strings 2 Slow': '立体声慢速弦乐 2',
  'Echo Pan': '立体声回声声像',
  'String Slap': '低音提琴拍弦',
  Thunder: '雷鸣声',
  'Horse Gallop': '马蹄奔跑声',
  'Door Creaking': '吱呀开门声',
  'Car-Stop': '汽车急刹声',
  Scream: '惊叫声',
  Lasergun: '激光枪声',
  'Howling Winds': '呼啸狂风',
  'Bird 2': '鸟鸣 2',
  Door: '关门声',
  'Car-Pass': '汽车飞驰声',
  Punch: '重拳击打声',
  Explosion: '爆炸声',
  Stream: '溪流潺潺声',
  Scratch: '黑胶搓碟声',
  'Car-Crash': '撞车声',
  'Heart Beat': '心跳声',
  Bubbles: '水泡咕噜声',
  Windchime: '风铃声',
  Siren: '警笛声',
  Footsteps: '脚步声',
  Train: '火车行进声',
  'Jet Plane': '喷气式飞机',
  'Stereo Grand Wet': '立体声大钢琴 (大混响)',
  'Bright Grand Wet': '明亮大钢琴 (大混响)',
  'Electric Grand Wet': '电子大钢琴 (大混响)',
  'Honky-Tonk Wet': '酒吧钢琴 (大混响)',
  'Chorused Tine EP': '合唱效果音叉电钢',
  'Chorused FM EP': '合唱效果 FM 电钢',
  'Coupled Harpsichord': '双层羽管键琴',
  'Vibraphone Wet': '颤音琴 (大混响)',
  'Marimba Wet': '马林巴琴 (大混响)',
  'Church Bells': '教堂钟声',
  'Detuned Tnwl. Organ': '微失谐音轮风琴',
  'Detuned Perc. Organ': '微失谐敲击风琴',
  'Pipe Organ 2': '教堂管风琴 2',
  'Italian Accordian': '意大利手风琴',
  Ukulele: '尤克里里',
  '12-String Guitar': '十二弦民谣吉他',
  'Hawaiian Guitar': '夏威夷滑棒吉他',
  'Chorused Clean Gt.': '合唱清音电吉他',
  'Funk Guitar': '放克切音电吉他',
  'Feedback Guitar': '回授电吉他',
  'Guitar Feedback': '吉他回授音',
  'Synth Bass 3': '合成贝斯 3',
  'Synth Bass 4': '合成贝斯 4',
  'Orchestra Pad': '管弦铺底',
  'Synth Strings 3': '合成弦乐 3',
  'Brass Section 2': '铜管合奏 2',
  'Synth Brass 3': '合成铜管 3',
  'Synth Brass 4': '合成铜管 4',
  'Sine Wave': '纯正弦波',
  'Doctor Solo': '医生独奏合成',
  'Taisho Koto': '日本大正琴',
  Castanets: '西班牙响板',
  'Concert Bass Drum': '交响大鼓',
  'Melodic Tom 2': '旋律嗵鼓 2',
  '808 Tom': 'TR-808 电子嗵鼓',
  Starship: '星际飞船',
  Carillon: '钟琴排钟',
  'Burst Noise': '爆发白噪',
  'Piano & Str.-Fade': '钢琴与渐弱弦乐叠音',
  'Piano & Str.-Sus': '钢琴与长音弦乐叠音',
  'Tine & FM EPs': '音叉与 FM 双电钢叠音',
  'Piano & FM EP': '钢琴与 FM 电钢叠音',
  'Tinkling Bells': '清脆小铃',
  'Bell Tower': '钟楼大钟',
  'Techno Bass': 'Techno 电子贝斯',
  'Pulse Bass': '脉冲波贝斯',
  'Stereo Strings Velo': '力度分层立体声弦乐',
  'Synth Strings 4': '合成弦乐 4',
  'Synth Strings 5': '合成弦乐 5',
  'Brass Section 3': '铜管合奏 3',
  "Whistlin'": '口哨声',
  'Sawtooth Stab': '锯齿波强奏',
  "Doctor's Solo": '独奏合成音色',
  'Harpsi Pad': '羽管键琴氛围铺底',
  'Solar Wind': '太阳风氛围',
  'Mystery Pad': '神秘氛围铺底',
  'Synth Chime': '合成钟铃',
  'Bright Saw Stack': '明亮锯齿波叠奏',
  'Cymbal Crash': '碎音大镲',
  'Filter Snap': '滤波弹响',
  Interference: '无线电干扰音',
  'Bell Piano': '钟铃钢琴叠音',
  'Bell Tine EP': '钟铃电钢叠音',
  'Christmas Bells': '圣诞雪橇铃',
  'Clean Guitar 2': '清音电吉他 2',
  'Mean Saw Bass': '厚重锯齿贝斯',
  'Full Orchestra': '全编制交响乐团',
  'Mono Strings Velo': '力度分层单声道弦乐',
  'Square Lead 2': '方波主音 2',
  'Saw Lead 2': '锯齿波主音 2',
  'Fantasia 2': '幻想铺底 2',
  'Solar Wind 2': '太阳风氛围 2',
  Tambourine: '铃鼓',
  'White Noise Wave': '白噪声波',
  'Shooting Star': '流星音效',
  'Woodwind Choir': '木管重奏组',
  'St Strings 2 Velo': '力度分层立体声弦乐 2',
  'Square Lead 3': '方波主音 3',
  'Saw Lead 3': '锯齿波主音 3',
  'Night Vision': '夜视仪氛围',
  'Stereo Grand Dry': '立体声大钢琴 (干声)',
  'Tine EP Wet': '音叉电钢 (大混响)',
  'FM EP Wet': 'FM 电钢 (大混响)',
  'Harpsichord Wet': '羽管键琴 (大混响)',
  Mandolin: '曼陀林',

  // Drumsets (Bank 120 / 128)
  Standard: '标准架子鼓组',
  'Standard Drums': '标准架子鼓组',
  'Standard Drums 2': '标准架子鼓组 2',
  Room: '房间自然鼓组',
  'Room Drums': '房间自然鼓组',
  Power: '强力摇滚鼓组',
  'Power Drums': '强力摇滚鼓组',
  Electronic: '电子鼓组',
  'Electronic Drums': '电子鼓组',
  'TR-808': 'TR-808/909 经典鼓机',
  '808/909 Drums': 'TR-808/909 经典鼓机',
  Dance: '舞曲鼓组',
  'Dance Drums': '舞曲鼓组',
  Jazz: '爵士鼓组',
  'Jazz Drums': '爵士鼓组',
  Brush: '鼓刷爵士鼓组',
  'Brush Drums': '鼓刷爵士鼓组',
  Orchestra: '交响打击乐组',
  'Orchestral Perc.': '交响打击乐组',
  SFX: '音效打击组',
  'SFX Kit': '特效音打击组',
};

const KEYWORD_FALLBACKS: Array<[RegExp, string]> = [
  [/\bgrand\b/i, '大钢琴'],
  [/\bpiano\b/i, '钢琴'],
  [/\bep\b|\belectric piano\b/i, '电钢琴'],
  [/\bharpsichord\b/i, '羽管键琴'],
  [/\borgan\b/i, '风琴'],
  [/\bguitar\b|\bgt\./i, '吉他'],
  [/\bbass\b/i, '贝斯'],
  [/\bstrings?\b/i, '弦乐'],
  [/\bviolin\b/i, '小提琴'],
  [/\bcello\b/i, '大提琴'],
  [/\bharp\b/i, '竖琴'],
  [/\bchoir\b|\bvox\b|\bvoice\b/i, '人声合唱'],
  [/\bbrass\b/i, '铜管'],
  [/\btrumpet\b/i, '小号'],
  [/\btrombone\b/i, '长号'],
  [/\bhorn\b/i, '圆号'],
  [/\bsax\b/i, '萨克斯'],
  [/\bflute\b/i, '长笛'],
  [/\bclarinet\b/i, '单簧管'],
  [/\boboe\b/i, '双簧管'],
  [/\blead\b/i, '合成主音'],
  [/\bpad\b/i, '合成铺底'],
  [/\bsynth\b/i, '合成器'],
  [/\bdrum|\bkit\b|\bperc/i, '鼓组打击乐'],
  [/\bbell/i, '钟铃'],
];

export function getInstrumentCategoryId(bank: number, program: number): string {
  if (bank >= 120) return 'drums';
  const prog = Math.max(0, Math.min(127, program));
  if (prog <= 7) return 'piano';
  if (prog <= 15) return 'chromatic';
  if (prog <= 23) return 'organ';
  if (prog <= 31) return 'guitar';
  if (prog <= 39) return 'bass';
  if (prog <= 47) return 'strings';
  if (prog <= 55) return 'ensemble';
  if (prog <= 63) return 'brass';
  if (prog <= 71) return 'reed';
  if (prog <= 79) return 'pipe';
  if (prog <= 87) return 'synth_lead';
  if (prog <= 95) return 'synth_pad';
  if (prog <= 103) return 'synth_fx';
  if (prog <= 111) return 'ethnic';
  return 'percussive';
}

export function translateSf2PresetName(rawName: string, bank: number, program: number): string {
  const trimmed = rawName.trim();
  const exact = SF2_EXACT_ZH[trimmed];
  if (exact) return exact;

  // Case-insensitive match
  const lower = trimmed.toLowerCase();
  for (const [k, v] of Object.entries(SF2_EXACT_ZH)) {
    if (k.toLowerCase() === lower) return v;
  }

  // Fallback for bank 0 standard GM programs if exact string differs
  if (bank === 0 && program >= 0 && program < GM_PROGRAM_ZH.length) {
    return `${GM_PROGRAM_ZH[program]} (${trimmed})`;
  }

  // Keyword translation fallback for external custom .sf2 files
  for (const [re, zh] of KEYWORD_FALLBACKS) {
    if (re.test(trimmed)) {
      return `${zh} · ${trimmed}`;
    }
  }

  return trimmed;
}

export function getTrackInstrumentLabel(inst: TrackInstrument): string {
  if (inst.kind === 'sfz') {
    return inst.felt > 0.35 ? '毛毡钢琴 (SFZ)' : '三角钢琴 (SFZ)';
  }
  return translateSf2PresetName(inst.preset_name, inst.bank, inst.program);
}
