# Recuperacion de indices obsoletos

## Alcance aprobado

MCPEE excluye los directorios generados `.next` de futuras indexaciones.
Cuando un resultado automatico del indice este obsoleto, MCPEE informa de la
evidencia no disponible y permite continuar tareas que no requieren cambiar
archivos, como arrancar una aplicacion local.
La comprobacion de archivos solicitados explicitamente y de objetivos de
modificacion conserva sus controles; no se ocultan errores de integridad.

## Limites

No se modifican proyectos de prueba ni se borran sus archivos o caches.
No se relajan aprobaciones ni se instala, despliega o publica automaticamente.
La visibilidad de aprobaciones en VS Code requiere una prueba independiente.

## Fuentes

El indice lexicografico selecciono archivos `.next` de League al solicitar
arrancar la aplicacion; uno ya no existia y el preanalisis detuvo la ejecucion.
La ruta de seleccion y preanalisis esta en
`packages/routing-engine/src/route.js`; la verificacion estricta esta en
`packages/knowledge-engine/src/unified.js`. Los ignorados por defecto estan en
`packages/source-engine/src/sync.js` y la comprobacion por objetivo de escritura
esta en `packages/execution-engine/src/copilot.js`.
