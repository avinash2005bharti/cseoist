import React, { useEffect, useState } from 'react';
import { Layers, ArrowRight, ArrowLeft, AlertTriangle, Users, CheckCircle2, X } from 'lucide-react';
import { useERP } from '../../context/ERPContext.jsx';
import { masterDataApi } from '../../api';

export default function MoveSemesterModal({
  section = null,
  semester = null,
  departmentId = null,
  direction = 'next',
  onClose,
  onSuccess,
}) {
  const { addToast } = useERP();

  const initialSourceSem = Number(semester || section?.semester || 5);
  const resolvedDeptId = departmentId || section?.department?._id || section?.department || '';
  const initialDir = direction === 'prev' || direction === 'previous' || direction === 'backward' ? 'prev' : 'next';

  const [sourceSemester, setSourceSemester] = useState(initialSourceSem);
  const [targetSemester, setTargetSemester] = useState(
    initialDir === 'next' ? Math.min(8, initialSourceSem + 1) : Math.max(1, initialSourceSem - 1)
  );
  const [tgMappings, setTgMappings] = useState({});
  const [allowUnassignedTg, setAllowUnassignedTg] = useState(false);
  const [teachers, setTeachers] = useState([]);
  const [preview, setPreview] = useState(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    const startSem = Number(semester || section?.semester || 5);
    const dir = direction === 'prev' || direction === 'previous' || direction === 'backward' ? 'prev' : 'next';
    setSourceSemester(startSem);
    setTargetSemester(dir === 'next' ? Math.min(8, startSem + 1) : Math.max(1, startSem - 1));
    setTgMappings({});
    setAllowUnassignedTg(false);
    setError(null);
  }, [semester, section?._id, direction]);

  useEffect(() => {
    masterDataApi
      .getTeachers({ department: resolvedDeptId || undefined, limit: 200, _skipGlobalLoader: true })
      .then((res) => {
        const list = Array.isArray(res?.data) ? res.data : (res?.data?.teachers || []);
        setTeachers(list);
      })
      .catch(() => setTeachers([]));
  }, [resolvedDeptId]);

  const handleSourceSemesterChange = (nextSource) => {
    const sem = Number(nextSource);
    setSourceSemester(sem);
    setTargetSemester(sem < 8 ? sem + 1 : sem - 1);
    setTgMappings({});
    setAllowUnassignedTg(false);
  };

  useEffect(() => {
    let cancelled = false;
    setLoadingPreview(true);
    setError(null);

    masterDataApi
      .previewMoveWholeSemester({
        departmentId: resolvedDeptId || undefined,
        sourceSemester,
        targetSemester,
      })
      .then((res) => {
        if (!cancelled) {
          setPreview(res?.data || null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setPreview(null);
          setError(err?.message || 'Unable to load whole-semester progression preview.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingPreview(false);
      });

    return () => {
      cancelled = true;
    };
  }, [resolvedDeptId, sourceSemester, targetSemester]);

  const isPromote = targetSemester > sourceSemester;
  const newYear = Math.ceil(targetSemester / 2);
  const currentYear = Math.ceil(sourceSemester / 2);
  const validTargets = [sourceSemester - 1, sourceSemester + 1].filter((sem) => sem >= 1 && sem <= 8);

  const previewSections = preview?.sections || [];
  const missingLetters = previewSections.filter(
    (s) =>
      !s.tgTeacherId &&
      !tgMappings[s.letter] &&
      (preview?.affectedStudents > 0 ? s.studentCount > 0 : true)
  );
  const requiresTgConfirmation = Boolean(
    preview?.yearChanged && isPromote && missingLetters.length > 0 && !allowUnassignedTg
  );
  const isBlocked = preview?.canProceed === false;

  const handleConfirm = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await masterDataApi.moveWholeSemester({
        departmentId: resolvedDeptId || undefined,
        sourceSemester,
        direction: isPromote ? 'next' : 'prev',
        targetSemester,
        tgMappings,
        allowUnassignedTg,
      });
      addToast(
        isPromote ? 'Whole Semester Promoted' : 'Whole Semester Demoted',
        res?.data?.message || `Moved all sections from Semester ${sourceSemester} to Semester ${targetSemester}.`,
        'success'
      );
      window.dispatchEvent(new Event('campusflow_sections_changed'));
      if (onSuccess) onSuccess(res?.data);
      onClose();
    } catch (err) {
      setError(
        err?.response?.data?.error?.message
          || err?.response?.data?.message
          || err?.message
          || 'Failed to move semester.'
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      style={{ zIndex: 100050 }}
      className="fixed inset-0 z-[100050] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-150"
    >
      <div
        className="bg-white rounded-3xl max-w-2xl w-full shadow-2xl border border-slate-200 p-6 space-y-4 max-h-[90vh] overflow-y-auto animate-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div
              className={`w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 ${
                isPromote
                  ? 'bg-blue-100 text-blue-700 border border-blue-200'
                  : 'bg-amber-100 text-amber-700 border border-amber-200'
              }`}
            >
              <Layers size={22} />
            </div>
            <div>
              <h3 className="font-heading font-black text-base text-slate-900 leading-tight">
                {isPromote ? 'Promote Entire Semester' : 'Demote Entire Semester'}
              </h3>
              <p className="text-xs text-slate-500 font-medium mt-0.5">
                {preview?.departmentCode || 'Department'} • Cuts & moves all sections together while keeping static sections equal in odd & even semesters
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={loading}
            className="text-slate-400 hover:text-slate-600 p-1 rounded-lg hover:bg-slate-100 transition-colors cursor-pointer"
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        {(error || preview?.blockingReason) && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700 flex items-start gap-2 font-medium">
            <AlertTriangle size={16} className="shrink-0 text-rose-600 mt-0.5" />
            <span>{error || preview?.blockingReason}</span>
          </div>
        )}

        {/* Source & Destination Semester Controls */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="text-xs font-bold text-slate-700 block mb-1">
              Select Source Semester
            </label>
            <select
              value={sourceSemester}
              disabled={loading}
              onChange={(e) => handleSourceSemesterChange(e.target.value)}
              className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-900"
            >
              {[1, 2, 3, 4, 5, 6, 7, 8].map((sem) => (
                <option key={sem} value={sem}>
                  Semester {sem} (Year {Math.ceil(sem / 2)})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="text-xs font-bold text-slate-700 block mb-1">
              Destination Semester
            </label>
            <div className="grid grid-cols-2 gap-2">
              {validTargets.map((semOption) => {
                const optionPromote = semOption > sourceSemester;
                const isSelected = targetSemester === semOption;
                return (
                  <button
                    key={semOption}
                    type="button"
                    disabled={loading}
                    onClick={() => setTargetSemester(semOption)}
                    className={`py-2 px-2.5 rounded-xl text-xs font-bold border flex items-center justify-center gap-1 cursor-pointer transition-all ${
                      isSelected
                        ? optionPromote
                          ? 'bg-blue-600 text-white border-blue-700 shadow-xs'
                          : 'bg-amber-600 text-white border-amber-700 shadow-xs'
                        : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    {optionPromote ? <ArrowRight size={13} /> : <ArrowLeft size={13} />}
                    <span>Sem {semOption}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Whole-Semester Summary Card */}
        <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 font-bold">
            <span className="text-slate-600">Transition Scope:</span>
            <span className="font-black text-slate-900 bg-white px-2.5 py-1 rounded-lg border border-slate-200">
              Sem {sourceSemester} (Yr {currentYear}) → Sem {targetSemester} (Yr {newYear})
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 font-bold pt-1.5 border-t border-slate-200/80">
            <span className="text-slate-600">Static Sections Structure:</span>
            <span className="font-black text-indigo-800 bg-indigo-50 px-2.5 py-0.5 rounded-lg border border-indigo-200">
              {loadingPreview
                ? 'Checking...'
                : `${preview?.totalSections || 0} Static Sections Preserved in Both Sem ${sourceSemester} & Sem ${targetSemester}`}
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 font-bold pt-1.5 border-t border-slate-200/80">
            <span className="text-slate-700 flex items-center gap-1.5">
              <Users size={13} className="text-slate-500" />
              Total Students to Move (Cut & Paste):
            </span>
            <span className="font-black px-2.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800">
              {preview?.affectedStudents ?? 0} Students
            </span>
          </div>
        </div>

        {/* Per-Section Mapping Preview Table */}
        {previewSections.length > 0 && (
          <div className="rounded-2xl border border-slate-200 overflow-hidden">
            <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 text-[11px] font-black uppercase tracking-wider text-slate-500 flex items-center justify-between">
              <span>Section-by-Section Mapping ({previewSections.length} Sections)</span>
              <span>{preview?.yearChanged && isPromote ? 'Target Year TG Assignment' : 'TG Assignment'}</span>
            </div>
            <div className="divide-y divide-slate-100 max-h-56 overflow-y-auto">
              {previewSections.map((secItem) => (
                <div
                  key={secItem.sourceSectionId}
                  className="px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs bg-white"
                >
                  <div className="flex items-center gap-2 min-w-0 flex-wrap">
                    <span className="font-black text-slate-900">{secItem.sourceCode}</span>
                    <ArrowRight size={12} className="text-blue-600 shrink-0" />
                    <span className="font-bold text-blue-700">{secItem.destinationCode}</span>
                    <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 font-bold text-[11px]">
                      {secItem.studentCount} students
                    </span>
                    {secItem.isOverlapping ? (
                      <span className="px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 font-bold text-[10px]">
                        Overlap ({secItem.destStudentCount} existing)
                      </span>
                    ) : secItem.destStudentCount > 0 ? (
                      <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 font-bold text-[10px]">
                        {secItem.destStudentCount} existing kept safe
                      </span>
                    ) : null}
                  </div>

                  <div className="shrink-0">
                    {preview?.yearChanged && isPromote && teachers.length > 0 ? (
                      <select
                        value={tgMappings[secItem.letter] || ''}
                        disabled={loading}
                        onChange={(e) =>
                          setTgMappings((prev) => ({
                            ...prev,
                            [secItem.letter]: e.target.value,
                          }))
                        }
                        className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold text-slate-800 max-w-[220px]"
                      >
                        <option value="">
                          {secItem.tgName ? `Default: ${secItem.tgName}` : 'Unassigned (Select TG)'}
                        </option>
                        {teachers.map((t) => (
                          <option key={t._id} value={t._id}>
                            {t.user?.name || 'Faculty'}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700">
                        <CheckCircle2 size={12} />
                        {secItem.tgName || 'HOD Direct Routing'}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {preview?.yearChanged && isPromote && missingLetters.length > 0 && (
          <label className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 border border-amber-200 text-[11px] font-semibold text-amber-900 cursor-pointer">
            <input
              type="checkbox"
              checked={allowUnassignedTg}
              onChange={(e) => setAllowUnassignedTg(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              Section(s) {missingLetters.map((m) => m.letter).join(', ')} do not have a Year {newYear} TG selected yet. Check to proceed with HOD-direct routing (you can assign TGs later).
            </span>
          </label>
        )}

        {/* Footer Actions */}
        <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-100">
          <button
            type="button"
            disabled={loading}
            onClick={onClose}
            className="px-4 py-2 rounded-xl text-xs font-bold text-slate-700 hover:bg-slate-50 border border-slate-200 transition-colors cursor-pointer disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={loading || loadingPreview || isBlocked || requiresTgConfirmation || Boolean(error)}
            onClick={handleConfirm}
            className={`px-5 py-2 rounded-xl text-xs font-bold text-white shadow-xs transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50 ${
              isPromote
                ? 'hod-btn-promote'
                : 'bg-amber-600 hover:bg-amber-700 active:bg-amber-800'
            }`}
          >
            {loading ? (
              <>
                <span className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                <span>Moving Semester {sourceSemester}...</span>
              </>
            ) : (
              <span>
                Confirm {isPromote ? 'Promote' : 'Demote'} Sem {sourceSemester} → Sem {targetSemester}
              </span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
