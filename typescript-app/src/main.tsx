import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { AuthProvider } from './context/AuthContext';
import { PublicConfigProvider } from './context/PublicConfigContext';
import './index.css';

const root = document.getElementById('root');
if (!root) throw new Error('Root element not found');

createRoot(root).render(
  <StrictMode>
    <PublicConfigProvider>
      <AuthProvider>
        <App />
      </AuthProvider>
    </PublicConfigProvider>
  </StrictMode>,
);
