import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { useAppStore } from './store/useAppStore'
import './index.css'

document.documentElement.dataset.theme = useAppStore.getState().theme
useAppStore.subscribe(({ theme }, previous) => {
  if (theme !== previous.theme) document.documentElement.dataset.theme = theme
})

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
