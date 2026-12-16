-- Giro comercial del cliente (receptor de factura), separado de su profesión.
-- El SII exige GiroRecep en factura y notas (reparo HED-1-844 si falta; máx. 40 caracteres en el
-- DTE, se trunca al emitir). Antes se usaba profesion_cliente como giro.

ALTER TABLE `proyectos`
  ADD COLUMN `giro_cliente` VARCHAR(80) DEFAULT NULL COMMENT 'Giro comercial del receptor para DTE'
  AFTER `profesion_cliente`;

-- Carga inicial única: el giro que ya se venía guardando en profesion_cliente.
UPDATE `proyectos`
   SET `giro_cliente` = LEFT(TRIM(`profesion_cliente`), 80)
 WHERE `giro_cliente` IS NULL
   AND `profesion_cliente` IS NOT NULL
   AND TRIM(`profesion_cliente`) <> '';
