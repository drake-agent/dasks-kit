/** Set by theme-boot.js, the one classic script, before any module runs. */
interface Window {
  dasksTheme?: { get(): { choice: string; mode: string }; set(choice: string | undefined): boolean };
}
