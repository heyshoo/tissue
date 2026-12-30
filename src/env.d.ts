/** Only there once `tissue-pictures` is (docs/DEPLOY.md), so not in wrangler.jsonc, from which the other names come. */
interface __BaseEnv_Env {
	/** Where visitors get saved pictures, an origin. Without it they come from this Worker. */
	PICTURES_URL?: string;
	/** `src/front.ts`, whose cache is to forget withdrawn links. */
	FRONT?: { purge(tags: string[]): Promise<void> };
}
