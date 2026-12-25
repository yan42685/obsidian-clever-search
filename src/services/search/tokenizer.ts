import { OuterSetting } from "src/globals/plugin-setting";
import { ChinesePatch } from "src/integrations/languages/chinese-patch";
import { getInstance } from "src/utils/my-lib";
import { AssetsProvider } from "src/utils/web/assets-provider";
import { logger } from "src/utils/logger";
import { singleton } from "tsyringe";
import { TokenizerCore, type TokenizerConfig } from "./tokenizer-core";


@singleton()
export class Tokenizer extends TokenizerCore {
	constructor() {
		super(Tokenizer.getConfig(), getInstance(ChinesePatch), (token) =>
			logger.debug(`excluded: ${token}`),
		);
	}
	/** Do not change segmentation when an installation has different cached assets. */
	static getWorkerConfig(): TokenizerConfig | undefined {
		const config = Tokenizer.getConfig();
		if (
			config.enableChinesePatch &&
			getInstance(ChinesePatch).getWorkerBinary() == null
		)
			return undefined;
		return { ...config };
	}
	static getWorkerBinary(): ArrayBuffer | undefined {
		return getInstance(ChinesePatch).getWorkerBinary();
	}
	static getConfig(): TokenizerConfig {
		const setting = getInstance(OuterSetting);
		const assets = getInstance(AssetsProvider).assets;
		return {
			get enableChinesePatch() {
				return setting.enableChinesePatch;
			},
			get enableStopWordsZh() {
				return setting.enableStopWordsZh;
			},
			get enableStopWordsEn() {
				return setting.enableStopWordsEn;
			},
			stopWordsZh: assets.stopWordsZh ?? undefined,
			stopWordsEn: assets.stopWordsEn ?? undefined,
		};
	}
}
