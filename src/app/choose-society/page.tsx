'use client';

import { ProtectedRoute } from '../../components/ProtectedRoute';
import { ChooseSocietyPage } from '../../views/ChooseSocietyPage';

export default function ChooseSociety() {
  return (
    <ProtectedRoute>
      <ChooseSocietyPage />
    </ProtectedRoute>
  );
}
