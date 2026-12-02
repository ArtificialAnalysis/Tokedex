/**
 * Runs before hydration (in <head>) to set the .dark class from the persisted
 * preference or the OS setting — prevents a flash of the wrong theme.
 */
export function ThemeScript() {
  const js = `(function(){try{var t=localStorage.getItem("theme");var d=t==="dark"||(!t&&matchMedia("(prefers-color-scheme: dark)").matches);document.documentElement.classList.toggle("dark",d);}catch(e){}})();`;
  return <script dangerouslySetInnerHTML={{ __html: js }} />;
}
