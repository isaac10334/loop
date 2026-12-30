// Independent entry. Neither the UI adapter nor any provider runs on this path.
import { recover } from './recovery';

document.querySelector('button')!.onclick = event => {
  if (event.isTrusted) document.querySelector('output')!.textContent = recover(sessionStorage);
};
