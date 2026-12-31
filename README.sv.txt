Linked Switches håller 2 till 10 på/av-enheter synkroniserade, så att varje brytare eller Homey-åtgärd ändrar alla samtidigt.

Om du vill kan du ange en enhet som primär. Den enheten styrs först och resten följer efter med en liten fördröjning för att inte belasta ditt Zigbee-nätverk.

Switch Master är till för scenliknande styrning: använd 1 master och 2 till 9 styrda enheter. Mastern kan styra alla enheterna, varje enhet kan fortfarande användas separat och mastern uppdateras när alla tillgängliga styrda enheter har samma läge.

Switch Master kan innehålla enheter som redan tillhör en Linked Switch-grupp, men bara en enhet per grupp för att undvika onödiga kommandon.

En gemensam synkroniseringslogg i appens inställningar hjälper dig att hitta misslyckade kommandon och enheter som är offline.
