# Rivernet Mail MCP

Plantilla reutilizable de diez herramientas MCP para un buzón personal en n8n. La implementación del nodo custom tiene versión **0.6.0** y el paquete raíz versión **1.0.0**. Este snapshot contiene sólo código redistribuible, pruebas sintéticas y una plantilla sin credenciales. No contiene una instalación ni configuración de producción. El campo `license: ISC` se conserva del manifiesto fuente; no se añade una licencia nueva.

## Tres identidades distintas

1. **Buzón**: usuario y contraseña o contraseña de aplicación IMAP/SMTP del titular. Sólo se guardan como credenciales n8n del proyecto personal.
2. **Cuenta n8n**: usuario propio de `https://wh.rivernet.com.mx`, proyecto personal y permiso para editar, ejecutar y publicar su workflow. El administrador instala el nodo custom si falta.
3. **Cliente MCP**: aplicación o agente que se conecta mediante OAuth n8n User Auth a la **URL de producción** del workflow publicado. La autorización del cliente no sustituye las credenciales del buzón ni la cuenta n8n.

## Solicitud copiable al administrador

> Solicito una cuenta n8n individual en wh.rivernet.com.mx, un proyecto personal y permisos para crear, editar, ejecutar y publicar mis propios workflows y credenciales. Necesito usar el nodo custom `CUSTOM.rivernetMailTool` versión 0.6.0 y un MCP Trigger con n8n User Auth (OAuth2) y Require Workflow Execute Permission activado. Solicito que se compruebe la disponibilidad del nodo y el acceso de ejecución para mi cuenta. No solicito acceso a workflows ni credenciales de otros usuarios. Yo registraré mis credenciales IMAP y SMTP en mi proyecto personal.

## Preparación del titular

1. El administrador de n8n verifica que Node.js >=20 y el paquete `n8n-node/` con su lock estén instalados y que el nodo `CUSTOM.rivernetMailTool` aparezca. La instalación y reinicio de n8n son operaciones de administración separadas, con autorización propia. No copie archivos del repositorio directamente sobre una instancia en uso.
2. En una copia local del repositorio, ejecute `npm run template:new`. El comando crea `n8n/rivernet-mail-<aleatorio>.json` con una ruta MCP única y nuevos IDs de nodo; no sobrescribe copias. Importe **ese archivo**, no `owner-template.json`, en su proyecto personal y mantenga el workflow inactivo. Una segunda copia requiere ejecutar el comando otra vez.
3. Cree una credencial **IMAP** de su buzón y selecciónela en las diez operaciones. Cree una credencial **SMTP** de la misma dirección y selecciónela sólo en `mail_send` y `mail_reply`. No pegue claves en el JSON ni comparta las credenciales con otro proyecto. Verifique TLS, servidor y puertos con el administrador de correo.
4. En MCP Trigger compruebe `authentication: n8nOAuth2`, `requireExecuteAccess: true` y la ruta única generada. Compruebe que las diez herramientas están conectadas. Guarde el borrador.
5. Ejecute `mail_profile({})` y `mail_folders({})` para probar conexión IMAP sin cambiar mensajes. `mail_folder_counts({"folder":"INBOX"})` consulta contadores. Si la cuenta no tiene mensajes sintéticos, no use mensajes reales para probar lectura. Para preparar un envío sin transmitirlo, use `rivernet_mail_send({"to":["destino@example.invalid"],"subject":"Prueba sintética","text":"Contenido sintético","dryRun":true})`; revise metadatos y no ejecute sin `dryRun` durante la prueba. `dryRun` compone en memoria sin SMTP, copia Sent ni reserva de idempotencia.
6. Publique el workflow configurado. Copie la **URL MCP de producción** mostrada por n8n, no la URL de prueba. Configure el cliente MCP con esa URL y autorícelo mediante n8n User Auth con la cuenta n8n que tiene permiso de ejecución. Compruebe `tools/list` y una llamada de solo lectura antes de permitir operaciones de envío.

## Operaciones y límites

`folders`, `folder_counts`, `profile`, `search`, `read`, `batch_read`, `thread`, `attachment`, `send` y `reply`. Las dos últimas requieren SMTP y petición explícita. Lecturas IMAP no marcan mensajes como vistos. `send` y `reply` admiten `dryRun`, `saveSent`, idempotencia, CC, adjuntos por referencia o inline y `signatureMode`. `auto` y `none` dejan el texto sin firma; `full` y `compact` agregan firma genérica Rivernet con la dirección del buzón y logo público. No hay borrado, movimiento, archivo, cambios de flags ni borradores. Los adjuntos de salida se limitan a 10; 20 MiB por archivo, 24 MiB decodificados totales y 36 MiB de MIME. Las referencias IMAP son opacas y ligadas a la cuenta.

## Revocación de una sola instancia

Desactive o archive **únicamente el workflow propio** y retire la autorización OAuth del cliente para esa instancia. Si la URL se expuso, genere una ruta nueva para ese workflow antes de republicar. Si ya no usará el buzón, retire de su proyecto las credenciales IMAP/SMTP propias sólo después de comprobar que no las usan otros workflows suyos. No desactive el nodo custom compartido ni otros workflows.

## Desarrollo local

`npm ci`, `npm --prefix n8n-node ci`, `npm run build:n8n-node` y `npm test` ejecutan pruebas offline con IMAP/SMTP simulados; no acceden a buzones. `npm run build:n8n-node` crea `n8n-node/dist/` para el administrador; el resultado compilado no se versiona. `npm run validate:template` comprueba plantilla, operaciones, conexiones y ausencia de credenciales y datos fijados. Los tests no sustituyen la validación de una instalación n8n concreta.
