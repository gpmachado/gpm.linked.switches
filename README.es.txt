Linked Switches mantiene sincronizados de 2 a 10 dispositivos ON/OFF, de modo que cualquier interruptor o acción de Homey los cambia todos a la vez.

Si quieres, puedes marcar un dispositivo como principal. Ese dispositivo se controla primero y los demás lo siguen con un pequeño retardo para no sobrecargar tu red Zigbee.

Switch Master sirve para un control similar al de una escena: usa 1 maestro y de 2 a 9 dispositivos controlados. El maestro puede accionar todos los dispositivos controlados, cada uno de ellos se puede seguir usando por separado y el maestro se actualiza cuando todos los dispositivos controlados disponibles tienen el mismo estado.

Switch Master puede incluir dispositivos que ya pertenecen a un grupo Linked Switch, pero solo uno por grupo para evitar comandos redundantes.

Un registro de sincronización común en los ajustes de la app te ayuda a detectar comandos fallidos y dispositivos sin conexión.
