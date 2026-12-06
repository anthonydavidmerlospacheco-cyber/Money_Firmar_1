# Money Firmar

Juego multijugador en línea (Node.js + WebSocket).

- `server.js`: servidor (salas, dinero compartido, partidas guardadas, jugadores en tiempo real)
- `public/`: Menu.html, los tres mundos (Normal, Navideño, Phonk) y `parkour.html` y `zombies.html` (minijuegos)

## Probar en tu PC
```
npm install
npm start
```
Abre http://localhost:3000

## Railway
1. Sube esta carpeta a GitHub.
2. En Railway: New Project > Deploy from GitHub repo.
3. Settings > Networking > Generate Domain.
4. Para que las partidas guardadas NO se borren al actualizar: añade un Volume
   montado en `/data` y una variable `DATA_DIR` = `/data`.

## Minijuego Zombies
- `zombies.html` (cliente, Three.js) + `zombies.js` (servidor autoritativo, sala `publico-zombies`).
- Oleada 1 = 5 zombies, oleada 2 = 10, y así +5 por oleada. Cada 5 oleadas hay un jefe (Krampus Zombi).
- Armas por kills: Pistola 0, Rifle 40, Escopeta 100, Minigun 150, SMG 200, Francotirador 250, Lanzacohetes 300, Láser 350.
- Es independiente de los mundos: no comparte dinero ni partidas guardadas.
