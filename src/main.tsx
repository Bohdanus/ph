import { createRoot } from 'react-dom/client';
import './index.scss';
import App from './App.tsx';
import { installMultiPhotoPreview } from './contexts/multi-photo-preview.ts';

installMultiPhotoPreview();

createRoot(document.getElementById('root')!).render(<App />);
