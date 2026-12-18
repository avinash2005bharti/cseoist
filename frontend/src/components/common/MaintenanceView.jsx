import React, { useState } from 'react';
import { Wrench, RefreshCw, LogOut, Clock } from 'lucide-react';
import { formatDateTimeIST } from '../../utils/constants.js';

export default function MaintenanceView({
  maintenanceMode,
  onRefresh,
  onLogout,
}) {
  const [checking, setChecking] = useState(false);

  const handleCheckStatus = async () => {
    if (!onRefresh) return;
    setChecking(true);
    try {
      await onRefresh();
    } finally {
      setChecking(false);
    }
  };

  const displayMessage =
    maintenanceMode?.message ||
    'CampusFlow Lite is currently undergoing scheduled maintenance. Please check back shortly once the administrator restores access.';

  return (
    <div className="cf-maintenance-wrap" role="status" aria-live="polite">
      <div className="cf-maintenance-card">
        <div className="cf-maintenance-icon">
          <Wrench size={30} />
        </div>

        <span className="cf-maintenance-badge">Maintenance Mode Active</span>

        <h1 className="cf-maintenance-title">Portal Under Scheduled Maintenance</h1>

        <p className="cf-maintenance-message">{displayMessage}</p>

        {maintenanceMode?.updatedAt && (
          <div className="cf-maintenance-meta">
            <Clock size={14} />
            <span>Updated: {formatDateTimeIST(maintenanceMode.updatedAt)}</span>
          </div>
        )}

        <div className="cf-maintenance-actions">
          <button
            type="button"
            onClick={handleCheckStatus}
            disabled={checking}
            className="cf-maintenance-btn-primary"
          >
            <RefreshCw size={15} className={checking ? 'animate-spin' : ''} />
            <span>{checking ? 'Checking...' : 'Check Status'}</span>
          </button>

          {onLogout && (
            <button
              type="button"
              onClick={onLogout}
              className="cf-maintenance-btn-secondary"
            >
              <LogOut size={15} />
              <span>Sign Out</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
