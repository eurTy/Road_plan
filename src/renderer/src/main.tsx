import React from 'react'
import ReactDOM from 'react-dom/client'
import { MeridianIntro } from './components/MeridianIntro'
import { useAppStore } from './store/useAppStore'
import './index.css'

document.documentElement.dataset.theme = useAppStore.getState().theme
useAppStore.subscribe(({ theme }, previous) => {
  if (theme !== previous.theme) document.documentElement.dataset.theme = theme
})

const App = React.lazy(() => import('./App'))

function Desktop() {
  const [ready, setReady] = React.useState(false)
  const [visible, setVisible] = React.useState(() => !window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  const finish = React.useCallback(() => setVisible(false), [])
  const onReady = React.useCallback(() => setReady(true), [])
  return <>
    <React.Suspense fallback={null}>
      <App onReady={visible && !ready ? onReady : undefined} />
    </React.Suspense>
    {visible && <MeridianIntro ready={ready} onFinish={finish} />}
  </>
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Desktop />
  </React.StrictMode>
)
