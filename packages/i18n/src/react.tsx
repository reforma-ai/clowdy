import { observer } from 'mobx-react-lite';
import { createContext, type ReactNode, useContext } from 'react';
import { I18nProvider } from 'react-aria';

import { type AppLocale, baseLocale, getLocale } from './locale';

const ariaLocales: Record<AppLocale, string> = { en: 'en-US', es: 'es-ES', ru: 'ru-RU' };
const LocaleContext = createContext<AppLocale>(baseLocale);

export const LocaleProvider = observer(function LocaleProvider({ children }: { children: ReactNode }) {
    const locale = getLocale();
    return (
        <LocaleContext.Provider value={locale}>
            <I18nProvider locale={ariaLocales[locale]}>{children}</I18nProvider>
        </LocaleContext.Provider>
    );
});

export function useAppLocale(): AppLocale {
    return useContext(LocaleContext);
}
