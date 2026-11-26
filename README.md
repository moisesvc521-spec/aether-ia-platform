# Aether

Chat web con Gemini y conversaciones privadas sincronizadas en Supabase. La clave de Gemini se mantiene en el servidor; el navegador no la recibe. Los chats, la sesión y el tema no se guardan en almacenamiento persistente del navegador. La sesión vive en memoria y se pierde al recargar la página o reiniciar el servidor.

## Despliegue en Render

1. Crea un proyecto en Supabase y ejecuta [`supabase/schema.sql`](./supabase/schema.sql) desde el SQL Editor.
2. Desde Authentication → Users, crea la cuenta autorizada con su correo y contraseña. No se crea desde la app.
3. En Authentication → Settings, desactiva el registro público.
4. En Supabase → API, copia la URL del proyecto y la clave `anon`/publishable.
5. Crea una clave de Gemini en Google AI Studio y comprueba las condiciones y cuotas actuales de su nivel gratuito. No habilites facturación si no quieres correr el riesgo de cargos.
6. Sube el repositorio a GitHub y en Render selecciona **New → Blueprint**. Render leerá `render.yaml` y creará el servicio web.
7. En el servicio, configura las variables marcadas como secretas: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `MASTER_EMAIL` y `GEMINI_API_KEY`. `GEMINI_MODEL` queda en `gemini-3.5-flash-lite` por defecto; verifica que el modelo y el nivel gratuito estén disponibles para tu cuenta y región.
8. Copia la URL HTTPS que Render asigna al servicio. En Supabase → Authentication → URL Configuration, establece esa URL como **Site URL** y añádela a las URLs permitidas. No actives el registro público.

Render ofrece un plan gratuito con límites y pausas por inactividad; puede tardar en despertar y suspender el servicio si agotas las cuotas gratuitas. Gemini limita las solicitudes gratuitas y sus modelos/condiciones cambian. Ningún plan gratuito garantiza servicio ilimitado o permanente. Mantén las claves en variables de entorno de Render o en `.env` local; no las subas al repositorio.

## Desarrollo local

Requiere Node.js 20.12 o posterior.

1. Copia `.env.example` a `.env` y completa `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `MASTER_EMAIL` y `GEMINI_API_KEY`.
2. En `GEMINI_MODEL`, usa un modelo habilitado para tu clave.
3. En Supabase → Authentication → URL Configuration, permite `http://127.0.0.1:4173`.
4. Ejecuta `npm start` y abre `http://127.0.0.1:4173`.

No compartas ni subas `.env` al repositorio. El `.gitignore` excluye ese archivo.

## Datos y privacidad

- Los chats se descargan desde Supabase después de iniciar sesión y se mantienen en memoria mientras la página está abierta; cada cambio se sincroniza con Supabase. Cerrar sesión borra esa copia de memoria.
- La app borra las claves antiguas de conversaciones y tema que una versión anterior pudo haber guardado en `localStorage`. El tema vuelve al modo claro y la sesión requiere iniciar sesión de nuevo al recargar.
- El identificador de sesión se mantiene solo en memoria en el navegador; el servidor lo asocia a los tokens de Supabase en memoria. No se usa cookie de sesión ni `localStorage`/`sessionStorage`. Al reiniciarse el servicio en Render hay que iniciar sesión otra vez.
- Supabase almacena hasta 500 conversaciones por usuario y las protege con Row Level Security.
- Gemini recibe el historial reciente del chat para generar respuestas. En el nivel gratuito Google puede usar entradas y respuestas para mejorar sus productos y permitir revisión humana; no envíes datos sensibles, personales o confidenciales. El nivel gratuito no está permitido para ofrecer aplicaciones a usuarios del EEE, Suiza o Reino Unido según las condiciones actuales de Gemini.
- Los adjuntos solo envían sus nombres; el contenido de los archivos no se carga ni se analiza.
- Solo el correo indicado en `MASTER_EMAIL` puede iniciar sesión. Las cuentas se crean en Supabase y el registro público está bloqueado también en la API.
- Se envían hasta los 30 mensajes más recientes como contexto al modelo.

La app evita persistir conversaciones, tema o sesión en almacenamiento del navegador, pero el navegador y el sistema operativo aún necesitan memoria temporal para mostrarla y pueden mantener otros datos técnicos ajenos a la app.
