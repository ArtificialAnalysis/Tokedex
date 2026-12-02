/**
 * Runs before paint (in <head>) to set html[data-<key>] from each switch's
 * stored preference (VIEW_SWITCHES: api, client, interface, platform), so
 * `:::when <key>=` blocks paint the reader's choice on the first frame. An
 * unknown or missing value leaves the attribute unset, and each page then
 * shows its first listed id (globals.css). Mirrors LanguageScript.
 */
import { VIEW_SWITCHES } from "@/lib/views.mjs";

export function ViewScript() {
  const switches = JSON.stringify(VIEW_SWITCHES.map((sw) => [sw.key, sw.storageKey, sw.ids]));
  const js =
    `(function(){var s=${switches};for(var i=0;i<s.length;i++){try{var v=localStorage.getItem(s[i][1]);` +
    `if(s[i][2].indexOf(v)>=0)document.documentElement.setAttribute("data-"+s[i][0],v);}catch(e){}}})();`;
  return <script dangerouslySetInnerHTML={{ __html: js }} />;
}
