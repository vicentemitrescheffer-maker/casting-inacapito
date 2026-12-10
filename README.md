# Casting Inacapito

App móvil para evaluar a los participantes del casting del corpóreo **Inacapito**.
Funciona **sin internet**. Cada jurado la usa en su teléfono. Cuando hay conexión, las
evaluaciones de todos los jurados se juntan en una planilla de Google.

## Qué hace

- **Participantes**: registro con N°, nombre, RUT (con validación del dígito verificador),
  email, teléfono y tipo. El teléfono ya trae el prefijo `+56 9`, así que solo se ingresan
  los 8 dígitos restantes. Si un RUT ya está registrado, aunque sea en otro teléfono, no se
  duplica. Con **Guardar y agregar otro** se registra a todos los participantes seguidos,
  antes de empezar a evaluar.
- **Una evaluación por jurado y participante**: si un jurado vuelve a evaluar a alguien, la
  nueva nota reemplaza la anterior. Al guardar una evaluación, la app pasa al siguiente
  participante que ese jurado aún no evalúa, por orden de N°.
- **Evaluación con rúbrica**: 6 criterios que se puntúan por creatividad de 1 a 5, con un
  máximo de **30 puntos**. Se pueden agregar observaciones.

  | # | Criterio |
  |---|----------|
  | 1 | Entrada triunfal de Inacapito |
  | 2 | Saludo |
  | 3 | Pose para fotos |
  | 4 | Cómo se ambienta en distintos contextos (ferias, colaboraciones, etc.) |
  | 5 | Carisma (forma de caminar, expresión y comunicación) |
  | 6 | Baile |

- **Pensada para el jurado**:
  - Una guía corta la primera vez que entra.
  - Una barra de avance y el botón **▶ Evaluar siguiente**.
  - Filtros *Por evaluar* y *Evaluados*.
  - Al evaluar, ve su posición en la lista (*Participante 3 de 12*) y puede moverse con los
    botones *Anterior* y *Siguiente*. La pantalla avanza sola al siguiente criterio.
  - Un aviso visible si el código del evento falta o es incorrecto.
- **Sin sesgo**: cada jurado ve el ranking y las notas de los demás recién cuando termina de
  evaluar. Quien coordina puede verlo antes con *"ver resultados igual"*.
- **Roles**: quien coordina activa su modo en *Ajustes → Coordinación* con un PIN
  (`COORD_KEY` en `Code.gs`). Solo la coordinación agrega, edita o elimina participantes. El
  servidor rechaza esos cambios si vienen de un jurado.
- **Cerrar la evaluación**: la coordinación la cierra desde Ajustes. Desde ese momento nadie
  puede modificar notas, el servidor también las rechaza, el ranking final queda visible para
  todos y la hoja *Resultados* indica *EVALUACIÓN CERRADA*. Se puede reabrir.
- **Guía de notas**: cada criterio muestra qué significa la nota elegida y la opción *"¿Qué
  significa cada nota?"*. Los textos están en `CRITERIA[].levels`, en `app.js`.
- **Mis notas**: lo que evaluó este jurado y los participantes que le faltan.
- **Resultados generales**: un ranking con el promedio de todos los jurados, el detalle por
  criterio y jurado, y el avance de cada jurado.
- **Exportar a Excel** (CSV con `;`): ranking, detalle por jurado y mis notas.
- **Respaldo**: exporta e importa en JSON para juntar datos sin internet.

## Uso para jurados

1. Abre el enlace de la app en el teléfono. Usa Chrome en Android o Safari en iPhone.
2. Instálala:
   - **Android**: Ajustes → *Instalar app*, o el menú ⋮ → *Instalar app*.
   - **iPhone**: Safari → *Compartir* → *Agregar a inicio*. Desde ahí en adelante, ábrela con el ícono.
3. Escribe tu nombre.
4. Escanea el **QR de configuración** que te pase el coordinador, o pega el enlace en
   *Ajustes → Pegar enlace de configuración*.
   > En iPhone, la app instalada guarda sus datos aparte de los de Safari. Pega el enlace en
   > Ajustes **después** de instalarla.
5. Evalúa. El indicador de arriba a la derecha muestra el estado de sincronización.
   Sin internet, todo queda guardado en el teléfono y se envía solo cuando vuelve la conexión.

## Configuración (coordinador, una sola vez)

La sincronización usa una Google Sheet con Apps Script ([apps-script/Code.gs](apps-script/Code.gs)).

1. Crea una Google Sheet nueva, por ejemplo *"Casting Inacapito – Resultados"*.
2. Ve a **Extensiones → Apps Script**, borra el contenido y pega todo el archivo `Code.gs`.
3. Cambia `CASTING_KEY` (el código del evento, para todos los jurados) y `COORD_KEY` (el
   PIN de coordinación) por valores propios.
4. Ve a **Implementar → Nueva implementación → Aplicación web**:
   - Ejecutar como: **Yo**
   - Quién tiene acceso: **Cualquier usuario**

   Autoriza los permisos y copia la URL que termina en `/exec`.
5. En la app, ve a **Ajustes → Configurar manualmente**, pega la URL y el código y toca
   **Guardar y probar**.
6. Toca **Compartir con otros jurados** para mostrar el QR o enviar el enlace.
   Ese enlace incluye el código de acceso, así que compártelo solo con el jurado.

La planilla tendrá tres hojas:
- **Resultados**: el ranking, que se actualiza en cada sincronización.
- **Participantes**: los datos crudos de los participantes.
- **Evaluaciones**: los datos crudos de las evaluaciones.

> Si modificas `Code.gs`, ve a *Implementar → Gestionar implementaciones → Editar → Versión:
> Nueva versión* para que la misma URL tome los cambios.

## Desarrollo

Es HTML, CSS y JavaScript sin dependencias ni paso de compilación.

| Archivo | Qué contiene |
|---------|--------------|
| `index.html`, `styles.css`, `app.js` | La app: vistas, estado, sincronización y exportaciones |
| `sw.js` | El service worker que guarda la app para usarla sin internet |
| `manifest.webmanifest`, `icons/` | Lo necesario para instalarla como PWA |
| `vendor/qrcode.js` | [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) 1.4.4 (MIT) |
| `apps-script/Code.gs` | El servidor de resultados (Google Apps Script) |

- **Probar en local**: sirve la carpeta con cualquier servidor estático, por ejemplo
  `npx serve .` o `python -m http.server`. El service worker necesita `localhost` o HTTPS.
- **Publicar cambios**: sube el número de `CACHE` en `sw.js` (y `APP_VERSION` en
  `app.js`) para que los teléfonos descarguen la versión nueva.
- **Datos**: se guardan en `localStorage` con una cola de cambios pendientes (*outbox*).
  Si dos teléfonos editan lo mismo, gana el cambio con `updatedAt` más reciente. El id de
  un participante es `p_<RUT>` y el de una evaluación es `<jurado>|<participante>`, así que
  hay una sola evaluación por jurado y participante. Los borrados son lógicos.
- **Publicación**: la app está en **https://casting-inacapito.vercel.app** (Vercel). Solo se
  publican los archivos de la lista de `.vercelignore`. La copia antigua en GitHub Pages solo
  muestra un aviso con el enlace a la nueva: Google marcó el dominio `*.github.io` de la cuenta
  como sospechoso y Chrome mostraba "sitio peligroso".
