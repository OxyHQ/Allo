import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from '../locales/en.json';
import es from '../locales/es.json';
import it from '../locales/it.json';

export const languages = ['en-US', 'es-ES', 'it-IT'];
const resources = {
  'en-US': { translation: en },
  'es-ES': { translation: es },
  'it-IT': { translation: it },
};
void i18n.use(initReactI18next).init({
  resources,
  lng: languages[0],
  fallbackLng: 'en-US',
  initAsync: false,
  interpolation: { prefix: '{', suffix: '}', escapeValue: false },
});
export async function setLanguage(language: string) {
  await i18n.changeLanguage(language);
}
export default i18n;
