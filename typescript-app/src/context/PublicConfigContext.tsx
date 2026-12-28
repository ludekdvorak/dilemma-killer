import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { PublicConfig } from '../../shared/contracts';
import { getPublicConfig } from '../api';

type AppConfig = Pick<PublicConfig, 'goPayConfigured' | 'supportUrl'>;

// Games stay open until the server says otherwise. The API enforces Premium on its own.
const defaults: AppConfig = { goPayConfigured: false, supportUrl: null };
const PublicConfigContext = createContext<AppConfig>(defaults);

export function PublicConfigProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<AppConfig>(defaults);

  useEffect(() => {
    const controller = new AbortController();
    getPublicConfig(controller.signal).then(setConfig).catch(() => undefined);
    return () => controller.abort();
  }, []);

  return <PublicConfigContext.Provider value={config}>{children}</PublicConfigContext.Provider>;
}

export function usePublicConfig(): AppConfig {
  return useContext(PublicConfigContext);
}
