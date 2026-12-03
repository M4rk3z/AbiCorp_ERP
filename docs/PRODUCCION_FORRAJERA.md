# Producción · Planta forrajera (alimento balanceado)

Plan de desarrollo del módulo de Producción de Abicorp ERP, orientado a una planta de alimento balanceado que produce **harina y pellet**, en **bulto y granel**.

**Principio: de lo macro a lo micro.** Todavía no conocemos la capacidad de las mezcladoras, si hay medicados ni qué básculas tienen. Por eso todo lo que dependa de la planta es **configurable y opcional**: el sistema funciona con datos básicos y se afina conforme se conoce la operación.

**Regla de integración:** todo se suma en archivos nuevos y se engancha a lo existente sin modificarlo (ver `CLAUDE.md`). Las fórmulas generan una lista de materiales (BOM) normal y las órdenes, consumos y entradas usan las funciones que ya existen en `src/core/production.js` e inventario. Ventas, Almacén y el resto del ERP siguen funcionando igual.

---

## Flujo de la planta

```
Fórmula (%)  →  Orden de producción (ton)  →  Bachadas  →  Pesaje por ingrediente
     │                                                            │
     └─ genera BOM normal                       descuenta inventario (lote del ingrediente)
                                                                  ↓
                 Lote de producto terminado (harina/pellet · bulto/granel)  →  Almacén
                                                                  ↓
                                      Trazabilidad: lote terminado ↔ lotes de ingredientes
```

---

## Fase 1 · Núcleo de planta (MVP)

**Objetivo:** producir con fórmula, en bachadas, con pesaje y lote trazable.

### Fórmulas
- La fórmula se captura en **% de inclusión** sobre una base de 1,000 kg, con versión y estado: borrador, activa u obsoleta.
- Por ingrediente: % de inclusión y tolerancia de pesaje en % (ej. ±2% para macros, ±0.5% para micros).
- Datos generales: especie, etapa, presentación (harina o pellet) y proceso asociado (ruta).
- Validación: la suma debe dar 100%.
- **Al activarla genera su BOM** (salida de 1,000 kg, cantidades en kg). La versión activa anterior pasa a obsoleta, igual que hoy.
- Costo por tonelada calculado con el `standard_cost` de cada ingrediente.

### Órdenes con bachadas
- La orden se crea con la función existente (producto, toneladas, almacén). La fórmula activa aporta BOM y ruta.
- **Plan de bachadas:** la orden se divide en N bachadas según un tamaño de bachada configurable (por mezcladora o por orden). Si no se conoce, se captura a mano.
- Mezcladoras: se usan los `resources` existentes (tipo `machine`) más una capacidad por bachada en kg, opcional.

### Pesaje por bachada
- Por bachada se muestra la lista de ingredientes con el kg teórico. El operador captura kg real y lote del ingrediente.
- Desviación en % contra la tolerancia. Si se sale, se marca y se pide una nota; no se bloquea, solo se alerta y queda registrado.
- Al cerrar la bachada, el consumo se registra con la acción `consume` existente de la orden, que mueve inventario con su lote.
- La captura es manual por ahora. Si las básculas lo permiten, se integran en la Fase 4.

### Producto terminado y lote
- Al terminar la orden, o por parcialidad, se registra el **lote terminado**: presentación (harina o pellet), empaque (granel o bulto de N kg), número de bultos y kg totales.
- El lote se crea en `inventory_lots` (tabla existente) y entra con la acción `receipt` existente.
- Folio de lote sugerido: `AAMMDD-FORMULA-##`, configurable.
- Merma = kg consumidos − kg terminados.

### Tablas nuevas (una sola migración)
| Tabla | Para qué |
|---|---|
| `feed_formulas` | Encabezado de fórmula: producto, versión, especie, etapa, presentación, ruta, `bom_id` generado, estado |
| `feed_formula_lines` | Ingrediente, % de inclusión, tolerancia |
| `feed_mixer_settings` | Capacidad por bachada (kg) de un `resource` |
| `feed_batches` | Bachadas de una orden: número, kg plan/real, mezcladora, estado, operador, horas |
| `feed_batch_weighings` | Pesaje: ingrediente, kg teórico/real, lote usado, desviación, fuera de tolerancia, movimiento de inventario |
| `feed_lot_details` | Detalle del lote terminado: orden, fórmula, presentación, empaque, bultos, kg |

### Pantallas (`public/modules/production.js`, carga bajo demanda)
1. **Tablero de planta**: toneladas del día y del mes, órdenes en curso, bachadas pendientes y alertas de tolerancia.
2. **Fórmulas**: lista, captura en %, costo por tonelada, activar versión.
3. **Orden en planta**: bachadas, avance y pesaje rápido, pensada para tablet en piso.
4. **Lotes**: lotes terminados y su detalle.

---

## Fase 2 · Control de planta y trazabilidad
- **Trazabilidad completa:** de un lote terminado a los lotes de ingredientes, y de un lote de ingrediente a todos los lotes de alimento donde se usó, por si hay que retirar producto.
- **Etapas del proceso** con merma por etapa: molienda, mezclado, peletizado (merma por humedad y finos), enfriado y ensacado.
- **Indicadores:** cumplimiento de fórmula (% de bachadas en tolerancia), merma por proceso, ton/hora por línea, costo real contra teórico por tonelada.
- **Programa de producción:** calendario de órdenes por línea o mezcladora.

## Fase 3 · Formulación (valor agregado)
- **Matriz nutricional:** catálogo editable de nutrientes (materia seca, proteína cruda, energía, fibra, grasa, Ca, P, lisina, metionina…) y valores por ingrediente.
- **Requerimientos por fórmula:** mínimo y máximo de cada nutriente, y mínimo y máximo de inclusión por ingrediente.
- **Análisis en vivo:** al capturar porcentajes, el aporte nutricional se calcula y se marca lo que queda fuera de especificación.
- **Formulación a mínimo costo:** optimizador por programación lineal que propone la fórmula más barata que cumple los requerimientos, con los costos actuales de los ingredientes.
- **Simulación de precios:** cómo cambia el costo por tonelada si sube el maíz o la soya, y qué fórmulas conviene reformular.
- La matriz nutricional y los requerimientos los define y valida un nutriólogo o zootecnista. El sistema calcula y propone; no sustituye el criterio técnico.

## Fase 4 · Micro (cuando se conozca la operación)
- **Medicados y aditivos regulados:** periodo de retiro, secuencia de producción y bachadas de limpieza para evitar contaminación cruzada, bitácora para SENASICA.
- **Integración de básculas:** lectura directa desde el navegador (Web Serial) o por un agente local, según el modelo de báscula.
- **Calidad:** liberación de lote con análisis de humedad, proteína y durabilidad de pellet, conectado al módulo de Calidad existente.
- **Conexión con Mantenimiento:** un paro de la peletizadora o la mezcladora bloquea o reprograma sus bachadas y alimenta la disponibilidad.

---

## Pendientes por confirmar con la planta
- [ ] Número de mezcladoras y capacidad por bachada
- [ ] Líneas de peletizado y capacidad (ton/h)
- [ ] Tamaños de bulto que manejan (40 kg, 25 kg, 20 kg…)
- [ ] Si producen medicados o usan aditivos regulados
- [ ] Marca y modelo de básculas, y si tienen salida de datos (serial/USB/red)
- [ ] Cómo nombran sus lotes hoy
- [ ] Quién formula hoy y con qué herramienta
