export const TARGET_LANGUAGES = [
  { id: 'vi', label: 'Tiếng Việt (vi)', shortLabel: '→ Việt (vi)', buttonText: '2. Dịch Việt' },
  { id: 'zh', label: 'Tiếng Trung (zh)', shortLabel: '→ Trung (zh)', buttonText: '2. Dịch Trung' },
  { id: 'ja', label: 'Tiếng Nhật (ja)', shortLabel: '→ Nhật (ja)', buttonText: '2. Dịch Nhật' },
  { id: 'en', label: 'Tiếng Anh (en)', shortLabel: '→ Anh (en)', buttonText: '2. Dịch Anh' },
]

export const DEFAULT_PRESETS_BY_LANG = {
  vi: { male: 'male_natural', female: 'female_natural' },
  zh: { male: 'zh_male_natural', female: 'zh_female_natural' },
  ja: { male: 'ja_male_natural', female: 'ja_female_natural' },
  en: { male: 'en_male_natural', female: 'en_female_natural' },
}

export const TRANSLATION_STYLE_PRESETS = [
  {
    id: 'auto_smooth',
    shortLabel: 'Tự nhiên (Ngữ cảnh)',
    pillLabel: 'Tự động',
    first_person: '',
    first_plural: '',
    second_person: '',
    second_plural: '',
    third_male: '',
    third_female: '',
    person_noun: '',
  },
  {
    id: 'xuanhuan',
    shortLabel: 'Cổ trang (Ta · Ngươi · Hắn · Kẻ)',
    pillLabel: 'Ta · Ngươi · Hắn · Kẻ',
    first_person: 'ta',
    first_plural: 'chúng ta',
    second_person: 'ngươi',
    second_plural: 'các ngươi',
    third_male: 'hắn',
    third_female: 'nàng',
    person_noun: 'kẻ',
  },
  {
    id: 'dramatic',
    shortLabel: 'Kịch tính (Tôi · Ngươi · Hắn · Kẻ)',
    pillLabel: 'Tôi · Ngươi · Hắn · Kẻ',
    first_person: 'tôi',
    first_plural: 'chúng ta',
    second_person: 'ngươi',
    second_plural: 'các ngươi',
    third_male: 'hắn',
    third_female: 'cô ta',
    person_noun: 'kẻ',
  },
  {
    id: 'modern_natural',
    shortLabel: 'Đời thường (Tôi · Bạn · Anh ta)',
    pillLabel: 'Tôi · Bạn · Anh ta',
    first_person: 'tôi',
    first_plural: 'chúng tôi',
    second_person: 'bạn',
    second_plural: 'các bạn',
    third_male: 'anh ta',
    third_female: 'cô ấy',
    person_noun: 'người',
  },
  {
    id: 'friends',
    shortLabel: 'Bạn bè (Tôi · Cậu · Anh ta)',
    pillLabel: 'Tôi · Cậu · Anh ta',
    first_person: 'tôi',
    first_plural: 'chúng ta',
    second_person: 'cậu',
    second_plural: 'các cậu',
    third_male: 'anh ta',
    third_female: 'cô ấy',
    person_noun: 'người',
  },
  {
    id: 'action_gritty',
    shortLabel: 'Giang hồ (Tao · Mày · Hắn · Tên)',
    pillLabel: 'Tao · Mày · Hắn · Tên',
    first_person: 'tao',
    first_plural: 'bọn tao',
    second_person: 'mày',
    second_plural: 'bọn mày',
    third_male: 'hắn',
    third_female: 'ả',
    person_noun: 'tên',
  },
]

export const PRONOUN_OPTIONS = {
  first_person: ['ta', 'tôi', 'tao', 'mình', 'bổn tọa', 'trẫm', 'tại hạ', 'huynh', 'đệ'],
  first_plural: ['chúng ta', 'bọn ta', 'chúng tôi', 'bọn tôi', 'bọn tao'],
  second_person: ['ngươi', 'bạn', 'cậu', 'mày', 'ngài', 'các hạ', 'huynh', 'đệ'],
  second_plural: ['các ngươi', 'bọn ngươi', 'các bạn', 'các cậu', 'bọn mày', 'các vị'],
  third_male: ['hắn', 'gã', 'y', 'tên đó', 'anh ta', 'ông ta', 'nó'],
  third_female: ['nàng', 'cô ta', 'cô ấy', 'ả', 'bà ta'],
  person_noun: ['kẻ', 'người', 'tên'],
}

export const JA_STYLE_PRESETS = [
  { id: 'auto_smooth', shortLabel: 'Tự nhiên (Ngữ cảnh)', pillLabel: 'Tự động' },
  { id: 'xuanhuan', shortLabel: 'Cổ trang / Samurai (我・お前)', pillLabel: 'Cổ trang (我・お前)' },
  { id: 'dramatic', shortLabel: 'Anime / Kịch tính (俺・お前)', pillLabel: 'Anime (俺・お前)' },
  { id: 'modern_natural', shortLabel: 'Đời thường rõ nét (会話)', pillLabel: 'Đời thường tự nhiên' },
  { id: 'action_gritty', shortLabel: 'Hành động / Gắt (俺・てめえ)', pillLabel: 'Gắt (俺・てめえ)' },
]

export const EN_STYLE_PRESETS = [
  { id: 'auto_smooth', shortLabel: 'Natural (Context)', pillLabel: 'Auto Natural' },
  { id: 'modern_natural', shortLabel: 'Conversational (I\'m / don\'t)', pillLabel: 'Conversational' },
  { id: 'dramatic', shortLabel: 'Cinematic / Dramatic', pillLabel: 'Cinematic' },
  { id: 'xuanhuan', shortLabel: 'Epic / Mythic', pillLabel: 'Epic / Mythic' },
  { id: 'action_gritty', shortLabel: 'Gritty / Direct (gonna/wanna)', pillLabel: 'Gritty / Direct' },
]

export const ZH_STYLE_PRESETS = [
  { id: 'auto_smooth', shortLabel: 'Tự nhiên (Ngữ cảnh)', pillLabel: 'Tự động' },
  { id: 'xuanhuan', shortLabel: 'Cổ trang / Tiên hiệp (古风)', pillLabel: 'Cổ trang (古风)' },
  { id: 'dramatic', shortLabel: 'Kịch tính / Phim ngắn', pillLabel: 'Kịch tính' },
  { id: 'modern_natural', shortLabel: 'Đời thường rõ nét (口语)', pillLabel: 'Đời thường' },
  { id: 'action_gritty', shortLabel: 'Hành động / Mạnh mẽ', pillLabel: 'Hành động' },
]

export function getStylePresetsForTarget(targetLang = 'vi') {
  if (targetLang === 'zh') return ZH_STYLE_PRESETS
  if (targetLang === 'ja') return JA_STYLE_PRESETS
  if (targetLang === 'en') return EN_STYLE_PRESETS
  return TRANSLATION_STYLE_PRESETS
}
