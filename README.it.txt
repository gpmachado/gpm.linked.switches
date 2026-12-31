Linked Switches mantiene sincronizzati da 2 a 10 dispositivi ON/OFF, così qualsiasi interruttore o azione di Homey li cambia tutti insieme.

Se vuoi, puoi impostare un dispositivo come principale. Quel dispositivo viene controllato per primo e gli altri lo seguono con un breve ritardo, per non sovraccaricare la rete Zigbee.

Switch Master è pensato per un controllo simile a quello di una scena: usa 1 master e da 2 a 9 dispositivi controllati. Il master può comandare tutti i dispositivi controllati, ognuno di essi resta utilizzabile singolarmente e il master si aggiorna quando tutti i dispositivi controllati disponibili hanno lo stesso stato.

Switch Master può includere dispositivi che appartengono già a un gruppo Linked Switch, ma solo uno per gruppo, per evitare comandi ridondanti.

Un registro di sincronizzazione comune nelle impostazioni dell'app ti aiuta a individuare i comandi non riusciti e i dispositivi offline.
