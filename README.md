# Entrenos

Tarjeta para Home Assistant para entrenar siguiendo un plan semanal: ves la rutina de hoy, apuntas el peso de cada ejercicio y guardas la sesión.

Todos los datos se guardan en entidades nativas de Home Assistant. La tarjeta no guarda nada por su cuenta.

| Entidad | Para qué |
| --- | --- |
| `calendar.plan_semanal` (Calendario local) | Un evento semanal por cada día con rutina. La descripción tiene un ejercicio por línea: `Press de banca plano \| 3x10` |
| `calendar.entrenos` (Calendario local) | El historial: un evento por sesión con los ejercicios hechos: `Press de banca plano \| 3x10 \| 60 kg` |
| `todo.catalogo_de_ejercicios` (Lista de tareas local) | El catálogo de ejercicios. La descripción de cada uno es su grupo muscular |

## Configuración

```yaml
type: custom:entrenos-card
plan_calendar: calendar.plan_semanal
history_calendar: calendar.entrenos
catalog: todo.catalogo_de_ejercicios
weekly_goal: 4
```

## Estado

- [x] Pestaña **Hoy**: rutina del día, casillas, peso por ejercicio (propone el último usado), Guardar sesión y Sesión libre
- [x] Pestaña **Plan**: montar la semana desde el catálogo (buscar, filtrar por grupo, crear ejercicios, ordenar, copiar a otro día); se repite cada semana
- [x] Se adapta a PC (columnas) y móvil (un día cada vez)
- [x] Pestaña **Progreso**: sesiones y minutos de la semana, racha de semanas cumpliendo el objetivo, total del mes, gráfica de 12 semanas e historial (ver, editar y borrar sesiones)
