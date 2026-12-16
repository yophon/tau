// scripts/site-playground.mjs bundles .css files with esbuild's "text" loader: the import is the
// file's content as a string.
declare module "*.css" {
	const text: string;
	export default text;
}
