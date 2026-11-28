-- Health Score: interruptor de telemetría por servidor.
--
-- Los backends antiguos de Agenda Clínica (v1.0.x y varios "v4") no tienen
-- /health-metrics y no se van a actualizar. El cron los llamaba cada hora
-- (404 tras 404) y sus clientes entraban al resumen de cartera con un score
-- solo financiero, mezclado con el de los que sí reportan uso.
--
-- telemetria_activa = 0: el cron no llama a ese servidor y el cliente queda
-- fuera del resumen (badges, distribución, snapshot diario). Su score
-- individual se sigue mostrando igual.
--
-- Aditiva: DEFAULT 1, así ningún servidor cambia de comportamiento hasta que
-- se apague a mano desde Synapse → Servidores.
ALTER TABLE `synapse_servidores`
    ADD COLUMN `telemetria_activa` tinyint(1) NOT NULL DEFAULT 1 COMMENT '0 = backend sin /health-metrics, fuera del resumen de Health Score';
