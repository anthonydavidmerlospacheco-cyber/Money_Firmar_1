# Money Firmar

Juego multijugador en línea (Node.js + WebSocket).

- `server.js`: servidor (salas, dinero compartido, partidas guardadas, jugadores en tiempo real)
- `public/`: Menu.html y los tres mundos (Normal, Navideño, Phonk)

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
