/** Text imports bundled by scripts/build.js (esbuild text loader). */
declare module '*.css' {
    const text: string;
    export default text;
}
declare module '*?text' {
    const text: string;
    export default text;
}

