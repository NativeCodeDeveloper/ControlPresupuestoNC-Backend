// Fechas y timestamps del DTE en hora oficial de Chile.
//
// El SII espera hora local chilena en TmstFirma, TSTED y TmstFirmaEnv (formato
// AAAA-MM-DDTHH:MI:SS, 19 caracteres, sin zona ni milisegundos) y la fecha local en FchEmis.
// `new Date().toISOString()` entrega UTC: adelanta la hora 3-4 h y, después de las ~21:00 en
// Chile, cambia la fecha de emisión al día siguiente. Ver INTEGRACION_DTE.md §2.4.

const FORMATO_CHILE = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
});

/**
 * Timestamp en hora de Chile, formato SII `AAAA-MM-DDTHH:MI:SS`.
 * @param {Date} [fecha=new Date()]
 * @returns {string}
 */
export function timestampChile(fecha = new Date()) {
    const p = Object.fromEntries(FORMATO_CHILE.formatToParts(fecha).map((part) => [part.type, part.value]));
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
}

/**
 * Fecha en hora de Chile, formato SII `AAAA-MM-DD` (FchEmis, FchRef).
 * @param {Date} [fecha=new Date()]
 * @returns {string}
 */
export function fechaChile(fecha = new Date()) {
    return timestampChile(fecha).slice(0, 10);
}
