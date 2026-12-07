import { createRoot } from 'react-dom/client';
import { StudioApp } from './App';
import './studio.css';

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(<StudioApp />);
}
