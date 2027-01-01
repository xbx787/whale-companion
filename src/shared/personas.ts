/** 人设预设：分发版只保留两版——正常版 AI 助手（默认）和女仆版小鲸；
 *  切换时同时替换人设文字、对话头像和桌面形象（视觉沿用鲸鱼娘形象）。 */
export interface PersonaPreset {
  id: string
  name: string
  trait: string
  /** 一句话，卡片上显示。 */
  tagline: string
  /** 人设文字；空字符串表示沿用 buildXiaojingPersona 的默认人设。 */
  persona: string
}

export const DEFAULT_PERSONA_ID = 'normal'

export const PERSONA_PRESETS: PersonaPreset[] = [
  {
    id: 'normal',
    name: '正常版',
    trait: '默认',
    tagline: '平实的 AI 助手，不卖萌、不称呼主人',
    persona: ''
  },
  {
    id: 'xiaojing',
    name: '小鲸',
    trait: '女仆版',
    tagline: '鲸鱼娘女仆，称呼主人',
    persona: ''
  }
]

export function personaById(id: string | null | undefined): PersonaPreset {
  return PERSONA_PRESETS.find((item) => item.id === id) ?? PERSONA_PRESETS[0]
}

export function isPersonaId(value: unknown): value is string {
  return typeof value === 'string' && PERSONA_PRESETS.some((item) => item.id === value)
}
