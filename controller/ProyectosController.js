import Proyectos, { validarDatosFacturacion } from "../model/Proyectos.js";
import { parsePagination } from "../utils/pagination.js";
import { emitUpdate } from "../config/socket.js";
import { enviarProyectoEmail } from "../services/proyectoEmailService.js";

/**
 * esEstadoFinalPago - Un proyecto Cancelado o Desactivado ya no debe generar
 * alertas de pago pendiente (el cliente dejó de usar el servicio). Se compara
 * por prefijo, case-insensitive, porque los nombres de estado en BD son
 * inconsistentes ("Desactivada" vs "Desactivado por no pago", etc.) y pueden
 * seguir cambiando desde /config.
 */
function esEstadoFinalPago(proyecto) {
    const nombre = (proyecto?.estado_nombre || "").toLowerCase();
    return nombre.startsWith("cancelad") || nombre.startsWith("desactivad");
}

/**
 * computeAlertaPago - Calcula el estado de alerta de facturación de un proyecto.
 * Lógica:
 *   - Proyecto Cancelado o Desactivado → null (ya no aplica alerta de pago)
 *   - Sin ciclo recurrente o sin fecha_proximo_pago → null (sin alerta)
 *   - > 7 días para vencer → "verde"
 *   - 0-7 días para vencer → "naranja"
 *   - Vencido (mismo día o pasado) → "rojo"
 *   - > 7 días vencido → "rojo" (la desactivación se maneja en auto-deactivate)
 */
function computeAlertaPago(proyecto) {
    if (esEstadoFinalPago(proyecto)) return null;
    if (!proyecto?.ciclo_facturacion || proyecto.ciclo_facturacion === "Unico") return null;
    if (!proyecto?.fecha_proximo_pago) return null;

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const vence = new Date(proyecto.fecha_proximo_pago);
    vence.setHours(0, 0, 0, 0);

    const diffMs = vence.getTime() - today.getTime();
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

    if (diffDays > 7) return "verde";
    if (diffDays >= 0) return "naranja";
    return "rojo";
}

/**
 * enrichProyectos - Agrega estado_alerta_pago y dias_para_vencer a cada proyecto.
 * También detecta proyectos con más de 7 días vencidos para auto-desactivar.
 */
async function enrichProyectos(proyectos) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    return proyectos.map((p) => {
        const alerta = computeAlertaPago(p);
        let diasParaVencer = null;

        if (!esEstadoFinalPago(p) && p.fecha_proximo_pago && p.ciclo_facturacion && p.ciclo_facturacion !== "Unico") {
            const vence = new Date(p.fecha_proximo_pago);
            vence.setHours(0, 0, 0, 0);
            diasParaVencer = Math.floor((vence.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
        }

        return { ...p, estado_alerta_pago: alerta, dias_para_vencer: diasParaVencer };
    });
}

/**
 * ProyectosController
 * Gestiona los proyectos del negocio: creación, seguimiento de estado,
 * registro de pagos recibidos y eliminación.
 * El código interno de cada proyecto se genera automáticamente si no se provee,
 * basándose en el tipo de proyecto y el último correlativo registrado.
 * Modelo: Proyectos.js
 */
export default class ProyectosController {
    constructor() {}

    /**
     * obtenerProyectos - Lista todos los proyectos activos.
     * Ruta: GET /api/proyectos
     * Query: limit, offset (paginación opcional, por defecto 500 registros)
     * Headers respuesta: x-pagination-limit, x-pagination-offset
     */
    static async obtenerProyectos(req, res) {
        try {
            const proyecto = new Proyectos();
            const pagination = parsePagination(req.query, { defaultLimit: 500, maxLimit: 2000 });
            const dataProyectos = await proyecto.selectAllProyectos(pagination);
            if (pagination) {
                res.set("x-pagination-limit", String(pagination.limit));
                res.set("x-pagination-offset", String(pagination.offset));
            }
            const enriched = await enrichProyectos(dataProyectos);
            return res.json(enriched);
        } catch (error) {
            console.error("[ProyectosController.obtenerProyectos]", error);
            return res.status(500).json({ message: "Error al obtener proyectos" });
        }
    }

    /**
     * obtenerProyectoPorId - Obtiene un proyecto específico por su ID.
     * Ruta: GET /api/proyectos/:id
     * Params: id (ID del proyecto)
     */
    static async obtenerProyectoPorId(req, res) {
        try {
            const { id } = req.params;
            if (!id) {
                return res.status(404).json({ message: "ID requerido" });
            }
            const proyecto = new Proyectos();
            const dataProyecto = await proyecto.selectProyectoById(id);
            if (!dataProyecto) {
                return res.status(404).json({ message: "Proyecto no encontrado" });
            }
            const [enriched] = await enrichProyectos([dataProyecto]);
            return res.json(enriched);
        } catch (error) {
            console.error("[ProyectosController.obtenerProyectoPorId]", error);
            return res.status(500).json({ message: "Error al obtener proyecto" });
        }
    }

    /**
     * crearProyecto - Crea un nuevo proyecto con todos sus datos.
     * Si no se provee codigo_interno (o es inválido), el modelo genera el siguiente
     * correlativo automáticamente según el tipo de proyecto.
     * Ruta: POST /api/proyectos
     * Body: {
     *   nombre (string, requerido),
     *   tipo_proyecto_id (number, requerido),
     *   estado_proyecto_id (number, requerido),
     *   nombre_cliente (string, requerido),
     *   monto_acordado (number, requerido),
     *   codigo_interno (string, opcional — se genera si se omite),
     *   rut_cliente, email_cliente, telefono_cliente, profesion_cliente (opcionales),
     *   direccion_cliente, comuna_cliente, giro_cliente (opcionales; obligatorios para emitir factura),
     *   fecha_creacion (YYYY-MM-DD, opcional — default hoy),
     *   fecha_entrega (YYYY-MM-DD, opcional),
     *   observaciones (string, opcional)
     * }
     */
    static async crearProyecto(req, res) {
        try {
            const {
                codigo_interno,
                nombre,
                tipo_proyecto_id,
                estado_proyecto_id,
                nombre_cliente,
                rut_cliente,
                email_cliente,
                telefono_cliente,
                profesion_cliente,
                monto_acordado,
                fecha_creacion,
                fecha_entrega,
                observaciones,
                ciclo_facturacion,
                fecha_inicio_servicio,
                fecha_proximo_pago,
                url_cobro_mercadopago,
                direccion_cliente,
                comuna_cliente,
                giro_cliente
            } = req.body;

            // Validar campos mínimos obligatorios
            if (!nombre || !tipo_proyecto_id || !estado_proyecto_id || !nombre_cliente || monto_acordado === undefined || monto_acordado === null || monto_acordado === '') {
                return res.status(400).json({ message: "Faltan datos requeridos" });
            }
            const montoNum = Number(monto_acordado);
            if (!Number.isFinite(montoNum) || montoNum < 0) {
                return res.status(400).json({ message: "monto_acordado debe ser un número válido (0 o mayor)" });
            }

            const proyecto = new Proyectos();

            // Generar codigo_interno automáticamente si no viene o excede la longitud máxima (10 chars)
            const autoGenerado = !codigo_interno || codigo_interno.length > 10;
            let codigoFinal = autoGenerado
                ? await proyecto.getNextCodigoInterno(tipo_proyecto_id)
                : codigo_interno;

            const { afecto_iva } = req.body;

            // getNextCodigoInterno no bloquea filas: si dos creaciones caen casi
            // simultáneas pueden calcular el mismo siguiente código. Reintentamos
            // regenerándolo solo cuando el choque es en un código auto-generado
            // (uk_proyectos_codigo_interno); si el código vino explícito del usuario,
            // el conflicto es real y se informa tal cual.
            let resultado;
            for (let intento = 0; ; intento++) {
                try {
                    resultado = await proyecto.insertProyecto(
                        codigoFinal, nombre, tipo_proyecto_id, estado_proyecto_id,
                        nombre_cliente, rut_cliente, email_cliente, telefono_cliente,
                        profesion_cliente, monto_acordado,
                        fecha_creacion || new Date().toISOString().split('T')[0],
                        fecha_entrega || null, observaciones,
                        ciclo_facturacion || "Unico", fecha_inicio_servicio || null, fecha_proximo_pago || null,
                        url_cobro_mercadopago || null,
                        afecto_iva !== undefined ? afecto_iva : 1,
                        direccion_cliente || null,
                        comuna_cliente || null,
                        giro_cliente || null
                    );
                    break;
                } catch (error) {
                    const esChoqueCodigo = error.code === 'ER_DUP_ENTRY' && String(error.sqlMessage || '').includes('codigo_interno');
                    if (autoGenerado && esChoqueCodigo && intento < 3) {
                        codigoFinal = await proyecto.getNextCodigoInterno(tipo_proyecto_id);
                        continue;
                    }
                    if (esChoqueCodigo) {
                        return res.status(409).json({ message: `El código interno "${codigoFinal}" ya existe.` });
                    }
                    throw error;
                }
            }

            emitUpdate('ncf:update');
            return res.status(201).json({ ok: true, id_proyecto: resultado.insertId, codigo_interno: codigoFinal });
        } catch (error) {
            console.error("[ProyectosController.crearProyecto]", error);
            return res.status(500).json({ message: "Error al crear proyecto" });
        }
    }

    /**
     * actualizarProyecto - Actualiza los datos completos de un proyecto.
     * El código interno no se puede cambiar una vez creado.
     * Ruta: PUT /api/proyectos/:id
     * Params: id
     * Body: { nombre, tipo_proyecto_id, estado_proyecto_id, nombre_cliente (requeridos), resto opcionales }
     */
    static async actualizarProyecto(req, res) {
        try {
            const { id } = req.params;
            const {
                nombre,
                tipo_proyecto_id,
                estado_proyecto_id,
                nombre_cliente,
                rut_cliente,
                email_cliente,
                telefono_cliente,
                profesion_cliente,
                monto_acordado,
                fecha_entrega,
                observaciones,
                ciclo_facturacion,
                fecha_inicio_servicio,
                fecha_proximo_pago,
                url_cobro_mercadopago,
                direccion_cliente,
                comuna_cliente,
                giro_cliente
            } = req.body;

            if (!id || !nombre || !nombre_cliente) {
                return res.status(400).json({ message: "Faltan datos requeridos (nombre o cliente)" });
            }

            const proyecto = new Proyectos();

            // Si el frontend no envió estado o tipo, conservamos los valores actuales de la BD
            let estadoFinal = estado_proyecto_id || null;
            let tipoFinal   = tipo_proyecto_id   || null;
            if (!estadoFinal || !tipoFinal) {
                const actual = await proyecto.selectProyectoById(id);
                if (!estadoFinal) estadoFinal = actual?.estado_proyecto_id || actual?.id_estado_proyecto || null;
                if (!tipoFinal)   tipoFinal   = actual?.tipo_proyecto_id   || actual?.id_tipo_proyecto   || null;
            }
            if (!estadoFinal) {
                return res.status(400).json({ message: "No se pudo determinar el estado del proyecto" });
            }

            const afecto_iva = req.body.afecto_iva;
            const resultado = await proyecto.updateProyecto(
                id, nombre, tipoFinal, estadoFinal,
                nombre_cliente, rut_cliente, email_cliente, telefono_cliente,
                profesion_cliente, monto_acordado, fecha_entrega, observaciones,
                ciclo_facturacion, fecha_inicio_servicio, fecha_proximo_pago,
                url_cobro_mercadopago ?? null,
                afecto_iva !== undefined ? afecto_iva : 1,
                direccion_cliente ?? null,
                comuna_cliente ?? null,
                giro_cliente
            );
            // affectedRows=0 indica que el proyecto no existe o fue eliminado
            if (!resultado || Number(resultado.affectedRows || 0) === 0) {
                return res.status(404).json({ message: "Proyecto no encontrado o eliminado" });
            }
            emitUpdate('ncf:update');
            return res.json({ ok: true, resultado });
        } catch (error) {
            console.error("[ProyectosController.actualizarProyecto]", error);
            return res.status(500).json({ message: "Error al actualizar proyecto" });
        }
    }

    /**
     * cambiarEstadoProyecto - Actualiza únicamente el estado de un proyecto.
     * Útil para avanzar el ciclo de vida sin tocar los otros campos.
     * Ruta: PATCH /api/proyectos/:id/estado
     * Params: id
     * Body: { estado_proyecto_id (number, requerido) }
     */
    /**
     * actualizarDatosFacturacion - Actualiza solo los datos de facturación del cliente
     * (razón social, RUT, giro, dirección, comuna, contacto) sin tocar el resto del proyecto.
     * Ruta: PATCH /api/proyectos/:id/datos-facturacion
     */
    static async actualizarDatosFacturacion(req, res) {
        try {
            const datos = req.body || {};
            const errores = validarDatosFacturacion(datos);
            if (errores.length) return res.status(400).json({ message: errores.join('; '), errores });

            const proyecto = new Proyectos();
            const resultado = await proyecto.updateDatosFacturacion(req.params.id, datos);
            if (!resultado || Number(resultado.affectedRows || 0) === 0) {
                return res.status(404).json({ message: "Proyecto no encontrado o sin datos para actualizar" });
            }
            emitUpdate('ncf:update');
            return res.json({ ok: true });
        } catch (error) {
            console.error("[ProyectosController.actualizarDatosFacturacion]", error);
            return res.status(500).json({ message: "Error al guardar los datos de facturación" });
        }
    }

    static async cambiarEstadoProyecto(req, res) {
        try {
            const { id } = req.params;
            const { estado_proyecto_id } = req.body;

            if (!id || !estado_proyecto_id) {
                return res.status(404).json({ message: "Faltan datos requeridos" });
            }

            const proyecto = new Proyectos();
            const resultado = await proyecto.updateEstadoProyecto(id, estado_proyecto_id);
            if (!resultado || Number(resultado.affectedRows || 0) === 0) {
                return res.status(404).json({ message: "Proyecto no encontrado o eliminado" });
            }
            emitUpdate('ncf:update');
            return res.json({ ok: true, resultado });
        } catch (error) {
            console.error("[ProyectosController.cambiarEstadoProyecto]", error);
            return res.status(500).json({ message: "Error al cambiar estado" });
        }
    }

    /**
     * eliminarProyecto - Realiza soft-delete de un proyecto.
     * affectedRows=0 indica que ya estaba eliminado o no existe.
     * Ruta: DELETE /api/proyectos/:id
     * Params: id
     */
    static async eliminarProyecto(req, res) {
        try {
            const { id } = req.params;
            if (!id) {
                return res.status(404).json({ message: "ID requerido" });
            }

            const proyecto = new Proyectos();
            const resultado = await proyecto.deleteProyecto(id);
            if (!resultado || Number(resultado.affectedRows || 0) === 0) {
                return res.status(404).json({ message: "Proyecto no encontrado o ya eliminado" });
            }
            emitUpdate('ncf:update');
            return res.json({ ok: true, softDelete: true, resultado });
        } catch (error) {
            console.error("[ProyectosController.eliminarProyecto]", error);
            return res.status(500).json({ message: "Error al eliminar proyecto" });
        }
    }

    /**
     * obtenerPagosBatch - Pagos de varios proyectos en una sola respuesta, agrupados
     * por id de proyecto. Evita el patrón N+1 de pedir GET /:id/pagos por cada
     * proyecto de una lista (usado por la vista de Ingresos).
     * Ruta: GET /api/proyectos/pagos-batch?ids=1,2,3
     */
    static async obtenerPagosBatch(req, res) {
        try {
            const ids = String(req.query.ids || "")
                .split(",")
                .map((v) => v.trim())
                .filter(Boolean);
            if (!ids.length) {
                return res.status(400).json({ message: "Parámetro 'ids' requerido" });
            }

            const proyecto = new Proyectos();
            const porProyecto = await proyecto.selectProyectoPagosBatch(ids);
            return res.json(porProyecto);
        } catch (error) {
            console.error("[ProyectosController.obtenerPagosBatch]", error);
            return res.status(500).json({ message: "Error al obtener pagos" });
        }
    }

    /**
     * obtenerPagosProyecto - Lista todos los pagos registrados para un proyecto.
     * Los pagos representan los abonos que hace el cliente sobre el monto acordado.
     * Ruta: GET /api/proyectos/:id/pagos
     * Params: id (ID del proyecto)
     * Query: limit, offset (paginación opcional)
     */
    static async obtenerPagosProyecto(req, res) {
        try {
            const { id } = req.params;
            if (!id) {
                return res.status(404).json({ message: "ID requerido" });
            }

            const proyecto = new Proyectos();
            const pagination = parsePagination(req.query, { defaultLimit: 500, maxLimit: 2000 });
            const dataPagos = await proyecto.selectProyectoPagos(id, pagination);
            if (pagination) {
                res.set("x-pagination-limit", String(pagination.limit));
                res.set("x-pagination-offset", String(pagination.offset));
            }
            return res.json(dataPagos);
        } catch (error) {
            console.error("[ProyectosController.obtenerPagosProyecto]", error);
            return res.status(500).json({ message: "Error al obtener pagos" });
        }
    }

    /**
     * registrarPagoProyecto - Registra un pago recibido de un cliente para un proyecto.
     * El monto de los pagos alimenta los ingresos del resumen financiero del período.
     * Acepta nombres de campo alternativos para compatibilidad con el frontend.
     * Ruta: POST /api/proyectos/:id/pagos
     * Params: id (ID del proyecto)
     * Body: {
     *   concepto | description (string, requerido),
     *   monto | amount (number, requerido),
     *   fecha_pago | date (YYYY-MM-DD, requerido),
     *   numero_comprobante | receipt (string, opcional),
     *   notas (string, opcional)
     * }
     */
    static async registrarPagoProyecto(req, res) {
        try {
            const { id } = req.params;
            const { concepto, description, monto, amount, fecha_pago, date, numero_comprobante, receipt, notas } = req.body;

            // Normalizar campos que aceptan dos nombres (compatibilidad frontend)
            const conceptoFinal = concepto || description;
            const montoFinal = Number(monto ?? amount);
            const fechaFinal = fecha_pago || date;
            const comprobanteFinal = numero_comprobante || receipt || null;

            if (!id || !conceptoFinal || !Number.isFinite(montoFinal) || montoFinal <= 0 || !fechaFinal) {
                return res.status(400).json({ message: "Faltan datos requeridos (concepto, monto, fecha) o el monto no es válido" });
            }

            const proyecto = new Proyectos();
            const resultado = await proyecto.insertProyectoPago(id, conceptoFinal, montoFinal, fechaFinal, comprobanteFinal, notas);
            emitUpdate('ncf:update');
            return res.json({ ok: true, resultado });
        } catch (error) {
            console.error("[ProyectosController.registrarPagoProyecto]", error);
            return res.status(500).json({ message: "Error al registrar pago" });
        }
    }

    // PUT /api/proyectos/:id/pagos/:pagoId
    static async actualizarPagoProyecto(req, res) {
        try {
            const { pagoId } = req.params;
            const { concepto, monto, fecha_pago, numero_comprobante, notas } = req.body;
            const montoNum = Number(monto);
            if (!concepto || !Number.isFinite(montoNum) || montoNum <= 0 || !fecha_pago) {
                return res.status(400).json({ message: "Faltan datos requeridos (concepto, monto, fecha_pago) o el monto no es válido" });
            }
            const proyecto = new Proyectos();
            const resultado = await proyecto.updateProyectoPago(pagoId, concepto, montoNum, fecha_pago, numero_comprobante ?? null, notas ?? null);
            emitUpdate('ncf:update');
            return res.json(resultado);
        } catch (error) {
            console.error("[ProyectosController.actualizarPagoProyecto]", error);
            return res.status(500).json({ message: "Error al actualizar pago" });
        }
    }

    // DELETE /api/proyectos/:id/pagos/:pagoId
    static async eliminarPagoProyecto(req, res) {
        try {
            const { pagoId } = req.params;
            const proyecto = new Proyectos();
            const resultado = await proyecto.deleteProyectoPago(pagoId);
            emitUpdate('ncf:update');
            return res.json(resultado);
        } catch (error) {
            console.error("[ProyectosController.eliminarPagoProyecto]", error);
            return res.status(500).json({ message: "Error al eliminar pago" });
        }
    }

    /**
     * enviarCorreoProyecto - Envía un correo relacionado a un proyecto (bienvenida,
     * solicitud de usuarios, finalización, etc), con el wrapper de marca NativeCode.
     * El texto (to/subject/body) llega editado desde el frontend — este endpoint
     * solo se encarga del envío real vía Brevo.
     * Ruta: POST /api/proyectos/:id/email/enviar
     * Body: { to (string, requerido — acepta varios separados por coma),
     *         subject (string, requerido), body o html (uno requerido),
     *         attachments (opcional, [{ content: base64, name }]) }
     */
    static async enviarCorreoProyecto(req, res) {
        try {
            const { to, subject, body, html, attachments } = req.body;
            if (!to || !subject || (!body && !html)) {
                return res.status(400).json({ message: "Faltan campos requeridos (to, subject, body o html)" });
            }
            const resultado = await enviarProyectoEmail({ to, subject, body, html, attachments });
            if (!resultado.ok) {
                return res.status(500).json({ message: resultado.error || "Error al enviar correo" });
            }
            return res.json({ ok: true, enviados: resultado.enviados });
        } catch (error) {
            console.error("[ProyectosController.enviarCorreoProyecto]", error);
            return res.status(500).json({ message: "Error al enviar correo" });
        }
    }
}
