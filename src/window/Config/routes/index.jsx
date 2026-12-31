import { lazy } from 'react';
import { Navigate } from 'react-router-dom';
import General from '../pages/General';

const Translate = lazy(() => import('../pages/Translate'));
const Study = lazy(() => import('../pages/Study'));
const Recognize = lazy(() => import('../pages/Recognize'));
const Service = lazy(() => import('../pages/Service'));
const History = lazy(() => import('../pages/History'));
const Hotkey = lazy(() => import('../pages/Hotkey'));
const Backup = lazy(() => import('../pages/Backup'));
const About = lazy(() => import('../pages/About'));

const routes = [
    {
        path: '/general',
        element: <General />,
    },
    {
        path: '/translate',
        element: <Translate />,
    },
    {
        path: '/study',
        element: <Study />,
    },
    {
        path: '/recognize',
        element: <Recognize />,
    },
    {
        path: '/hotkey',
        element: <Hotkey />,
    },
    {
        path: '/service',
        element: <Service />,
    },
    {
        path: '/history',
        element: <History />,
    },
    {
        path: '/backup',
        element: <Backup />,
    },
    {
        path: '/about',
        element: <About />,
    },
    {
        path: '/',
        element: <Navigate to='/general' />,
    },
];

export default routes;




