import { initReactI18next } from 'react-i18next';
import { createChatTranslations, languages } from './translations';

export { languages };
const i18n = createChatTranslations(languages[0], initReactI18next);

export async function setLanguage(language: string) {
  await i18n.changeLanguage(language);
}
export default i18n;
