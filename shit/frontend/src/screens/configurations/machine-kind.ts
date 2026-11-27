// Тип машины по интеграции профиля: правила АС КРСПС и вид сбоку
export type MachineKind = 'rsm' | 'iskra' | 'kzt' | '';

export const machineKind = (integration = ''): MachineKind =>
    integration.startsWith('rsm') ? 'rsm' : integration.startsWith('iskra') ? 'iskra' : integration.startsWith('kzt') ? 'kzt' : '';

export const KIND_TITLE: Record<MachineKind, string> = { rsm: 'РСМ-2000', iskra: 'Искра', kzt: 'КЖТ', '': 'Без правил' };

// Своя картинка у РСМ-2000 и у Искры (АС-01); у остальных — чертёж МПТ
export const machineImage = (kind: MachineKind) =>
    `/machines/${kind === 'rsm' ? 'rsm-2000' : kind === 'iskra' ? 'ac-01' : 'mpt'}.webp`;
