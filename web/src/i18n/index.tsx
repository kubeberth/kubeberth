import React, { createContext, useContext, useState } from 'react';
import { zh } from './zh';
import { en } from './en';

export type Lang = 'zh' | 'en';
export type Dict = typeof zh;

interface I18nCtx {
  lang: Lang;
  setLang: (l: Lang) => void;
  t: Dict;
}

const I18nContext = createContext<I18nCtx>({
  lang: 'zh',
  setLang: () => {},
  t: zh,
});

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [lang, setLangState] = useState<Lang>(() => {
    const saved = localStorage.getItem('kb_lang');
    return saved === 'en' ? 'en' : 'zh';
  });

  const setLang = (l: Lang) => {
    setLangState(l);
    localStorage.setItem('kb_lang', l);
  };

  return (
    <I18nContext.Provider value={{ lang, setLang, t: lang === 'en' ? en : zh }}>
      {children}
    </I18nContext.Provider>
  );
}

export function useI18n() {
  return useContext(I18nContext);
}
