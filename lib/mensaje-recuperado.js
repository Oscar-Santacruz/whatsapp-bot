// Mensajes que WhatsApp retuvo y entrega tarde.
//
// Cuando una sesión deja de recibir (caída larga, o la cola offline trabada por `<status>` sin ackear,
// WhiskeySockets/Baileys#2858), al destrabarse WhatsApp manda todo junto y con horas de atraso. Baileys lo
// entrega como `append`; lo en vivo llega como `notify`. Esos mensajes salen al SAAS marcados `replay`: los
// guarda, pero un comprobante queda en revisión manual en vez de cobrarse solo y nadie contesta tarde.

/** Desde cuántos segundos de atraso un `append` se trata como recuperado (0 lo apaga). */
const RECUPERADO_DESDE_S = Number(process.env.INBOUND_RECUPERADO_DESDE_S ?? 600)

/** Una reconexión normal también trae `append`, pero de segundos: por eso el piso. */
export function esMensajeRecuperado(type, atrasoS, desdeS = RECUPERADO_DESDE_S) {
    return desdeS > 0 && type === 'append' && atrasoS >= desdeS
}
