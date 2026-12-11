import { RouterProvider } from 'react-aria-components';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';

import { AppContent } from './App';
import { adminRoute } from './administration/Administration';
import {
    AccountPage,
    OrganizationsPage,
    PeoplePage,
    PolicyPage,
    SpaceDetailPage,
    SpacesPage,
} from './administration/Pages';

import type { ReactNode } from 'react';

export function LegacyRedirect() {
    const query = new URLSearchParams(useLocation().search);
    const path = adminRoute(
        query.get('organization') ?? undefined,
        query.get('page') ?? 'overview',
        query.get('space') ?? undefined
    );
    for (const key of ['organization', 'page', 'space']) query.delete(key);
    return <Navigate replace to={path + (query.size ? `?${query}` : '')} />;
}
function Navigation({ children }: { children: ReactNode }) {
    const navigate = useNavigate();
    return <RouterProvider navigate={navigate}>{children}</RouterProvider>;
}
export function Router() {
    return (
        <BrowserRouter>
            <Navigation>
                <Routes>
                    <Route element={<AppContent />}>
                        <Route index element={<LegacyRedirect />} />
                        <Route path="organizations" element={<OrganizationsPage />} />
                        <Route path="organizations/:organizationId/spaces" element={<SpacesPage />} />
                        <Route path="organizations/:organizationId/spaces/:spaceId" element={<SpaceDetailPage />} />
                        <Route path="organizations/:organizationId/people" element={<PeoplePage />} />
                        <Route path="organizations/:organizationId/policy" element={<PolicyPage />} />
                        <Route path="account" element={<AccountPage />} />
                        {['login', 'signup', 'forgot-password', 'reset-password', 'desktop-authorize'].map(path => (
                            <Route key={path} path={path} element={<Navigate to="/organizations" replace />} />
                        ))}
                        <Route path="*" element={<Navigate to="/organizations" replace />} />
                    </Route>
                </Routes>
            </Navigation>
        </BrowserRouter>
    );
}
