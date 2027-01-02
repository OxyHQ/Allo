import { createInstance, type i18n, type ThirdPartyModule } from 'i18next';
import en from '../locales/en.json';
import es from '../locales/es.json';
import it from '../locales/it.json';

export const languages = ['en-US', 'es-ES', 'it-IT'];
const resources = {
  'en-US': { translation: en },
  'es-ES': { translation: es },
  'it-IT': { translation: it },
};

function locale(language: string) {
  const base = language.split(/[-_]/)[0]?.toLowerCase();
  return languages.find((item) => item.split('-')[0] === base) ?? languages[0];
}

// A host's default instance, resources and interpolation syntax stay intact.
export function createChatTranslations(language: string, plugin?: ThirdPartyModule): i18n {
  const instance = createInstance();
  if (plugin) instance.use(plugin);
  void instance.init({
    resources,
    lng: locale(language),
    fallbackLng: languages[0],
    initAsync: false,
    interpolation: { prefix: '{', suffix: '}', escapeValue: false },
  });
  return instance;
}
