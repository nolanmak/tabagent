// Built into dist/page.js, and into dist/index.js as a string. Installed as globalThis.__ta in an isolated world.
import { NEEDS_ELEMENT, pageApi } from "./api";
import { installPage } from "./index";

installPage(pageApi, NEEDS_ELEMENT);
