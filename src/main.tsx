import { createRoot } from 'react-dom/client';
import './index.scss';
import App from './App.tsx';
import { MultiPhotoPreviewNotice } from './components/Common/MultiPhotoPreviewNotice.tsx';
import { installMultiPhotoPreview, multiPhotoPreviewNotice } from './contexts/multi-photo-preview.ts';

installMultiPhotoPreview();

createRoot(document.getElementById('root')!).render(
  <>
    <App />
    <MultiPhotoPreviewNotice message={multiPhotoPreviewNotice()} />
  </>
);
