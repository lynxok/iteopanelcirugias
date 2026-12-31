import React, { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
    Calendar,
    ChevronLeft,
    ChevronRight,
    Search,
    Filter,
    ArrowUpRight,
    ArrowDownRight,
    Clock,
    User,
    Activity,
    Users,
    Stethoscope,
    Building2,
    CheckCircle2,
    CalendarDays,
    BarChart3,
    ArrowRight,
    Download,
    TrendingUp,
    AlertCircle,
    BrainCircuit,
    Maximize2,
    LayoutDashboard,
    FileSpreadsheet,
    PlusCircle,
    Info,
    Eye,
    Zap,
    X,
    Database
} from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell, PieChart, Pie, LineChart, Line, AreaChart, Area, ScatterChart, Scatter, ZAxis, ComposedChart, Legend } from 'recharts';
import nomencladorMapping from '../src/data/nomenclador_mapping.json';
import * as XLSX from 'xlsx';
import {
    format,
    startOfWeek,
    endOfWeek,
    startOfMonth,
    endOfMonth,
    startOfQuarter,
    endOfQuarter,
    startOfYear,
    endOfYear,
    isSameDay,
    isSameMonth,
    isSameQuarter,
    isSameYear,
    isWeekend,
    addDays,
    addMonths,
    subDays,
    subWeeks,
    subMonths,
    subQuarters,
    subYears,
    eachDayOfInterval,
    eachMonthOfInterval,
    eachQuarterOfInterval,
    eachYearOfInterval,
    differenceInDays,
    parseISO,
    isValid
} from 'date-fns';
import { es } from 'date-fns/locale';
import { useAuth } from '../src/lib/AuthContext';
import { supabase } from '../src/lib/supabase';
import { Surgery } from '../types';
import ProgressBar from '../components/ProgressBar';
import { utils, writeFile } from 'xlsx';
import HospitalizationStats from './HospitalizationStats';

// Helper to parse "YYYY-MM-DD" reliably into a local Date object without Timezone shifting
const parseLocalDate = (dateStr: string) => {
    if (!dateStr) return null;
    const [year, month, day] = dateStr.split('-').map(Number);
    return new Date(year, month - 1, day);
};

// Helper to normalize procedure codes (remove dots, hyphens, brackets, spaces, and make uppercase)
const normalizeCode = (code: string) => {
    return code.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
};

// Pre-process nomenclador mapping with normalized keys
const normalizedNomencladorMapping = Object.fromEntries(
    Object.entries(nomencladorMapping.mapping).map(([key, val]) => [
        normalizeCode(key),
        val
    ])
);

// Helper to parse procedure code and clean name
const extractProcedureCodeAndName = (procedureName: string) => {
    if (!procedureName) return { code: '', cleanName: '' };
    const cleanProc = procedureName.trim();
    
    // Format 1: [CODE] Name
    const bracketMatch = cleanProc.match(/^\[(.*?)\]\s*([\s\S]*)$/);
    if (bracketMatch) {
        return {
            code: bracketMatch[1].trim(),
            cleanName: bracketMatch[2].trim()
        };
    }
    
    // Format 2: CODE followed by separator (colon, hyphen, or space) and Name
    // A code starts with letters/numbers and has at least one dot or hyphen, e.g. PC.09.01 or 121.01.01
    const genericMatch = cleanProc.match(/^([A-Za-z0-9]+(?:[\.\-][A-Za-z0-9]+)+)\s*[\s\-:]\s*([\s\S]*)$/);
    if (genericMatch) {
        return {
            code: genericMatch[1].trim(),
            cleanName: genericMatch[2].trim()
        };
    }

    // Format 3: Just the CODE (e.g. "PC.09.01")
    const codeOnlyMatch = cleanProc.match(/^([A-Za-z0-9]+(?:[\.\-][A-Za-z0-9]+)+)$/);
    if (codeOnlyMatch) {
        return {
            code: codeOnlyMatch[1].trim(),
            cleanName: ''
        };
    }

    // Format 4: CODE: Name (fallback for codes without dots/hyphens but short prefix with colon)
    const colonMatch = cleanProc.match(/^([^:\n]+?)\s*:\s*([\s\S]*)$/);
    if (colonMatch) {
        const prefix = colonMatch[1].trim();
        const suffix = colonMatch[2].trim();
        if (/\d/.test(prefix) || prefix.length < 15) {
            return {
                code: prefix,
                cleanName: suffix
            };
        }
    }

    return {
        code: '',
        cleanName: cleanProc
    };
};

// Global in-memory cache for instant dashboard transitions
let resultsDashboardCache: {
    rawOrs: any[];
    rawSurgeries: any[];
    rawAdmissions: any[];
    timestamp: number;
} | null = null;

const PUNCTUALITY_TOLERANCE_MIN = 15;

const KPI_COLOR_MAP: Record<string, string> = {
    blue: 'bg-blue-50 text-blue-600',
    emerald: 'bg-emerald-50 text-emerald-600',
    red: 'bg-red-50 text-red-600',
    purple: 'bg-purple-50 text-purple-600',
    amber: 'bg-amber-50 text-amber-600',
    indigo: 'bg-indigo-50 text-indigo-600'
};

const parseTimeToMinutes = (timeStr?: string | null): number | null => {
    if (!timeStr) return null;
    const parts = timeStr.trim().split(':').map(Number);
    if (parts.length < 2 || isNaN(parts[0]) || isNaN(parts[1])) return null;
    return parts[0] * 60 + parts[1];
};

const getTodayBuenosAires = (): string => {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Argentina/Buenos_Aires',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(new Date());
};

const enrichSurgeryStatus = (
    surgery: any,
    _admissionsMap: Record<string, any[]>,
    todayStr: string = getTodayBuenosAires()
) => {
    const hasRealEndTime = Boolean(surgery.surgery_date && surgery.actual_end_time);
    const orObj = Array.isArray(surgery.operating_rooms) ? surgery.operating_rooms[0] : surgery.operating_rooms;
    const isAmbulatory = Boolean(surgery.is_ambulatory || orObj?.is_ambulatory);
    const isCompletedPastAmbulatory = Boolean(
        surgery.surgery_date &&
        isAmbulatory &&
        surgery.status === 'completed' &&
        surgery.surgery_date < todayStr
    );
    const isFinished = hasRealEndTime || isCompletedPastAmbulatory;
    if (isFinished) {
        return { ...surgery, status: 'completed' };
    }
    if (surgery.status === 'completed') {
        return { ...surgery, status: surgery.surgery_date ? 'scheduled' : 'pending_validation' };
    }
    return surgery;
};

const getPeriodDates = (
    activePeriod: string, 
    refDate: Date, 
    customRange: { start: string, end: string }
) => {
    let startDate = startOfMonth(refDate);
    let endDate = endOfMonth(refDate);

    if (activePeriod === 'Esta Semana') {
        startDate = startOfWeek(refDate, { weekStartsOn: 1 });
        endDate = endOfWeek(refDate, { weekStartsOn: 1 });
    } else if (activePeriod === 'Este Mes') {
        startDate = startOfMonth(refDate);
        endDate = endOfMonth(refDate);
    } else if (activePeriod === 'Este Trimestre') {
        startDate = startOfMonth(subMonths(refDate, 2));
        endDate = endOfMonth(refDate);
    } else if (activePeriod === 'Este Año') {
        startDate = startOfYear(refDate);
        endDate = endOfYear(refDate);
    } else if (activePeriod === 'Personalizado') {
        startDate = parseLocalDate(customRange.start) || startOfMonth(refDate);
        endDate = parseLocalDate(customRange.end) || endOfMonth(refDate);
    }
    return { startDate, endDate };
};

const getPreviousPeriodDates = (
    activePeriod: string,
    startDate: Date,
    endDate: Date
) => {
    const today = new Date();
    const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const startMidnight = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
    const endMidnight = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());

    const isCurrentPeriod = todayMidnight >= startMidnight && todayMidnight <= endMidnight;

    let prevStartDate: Date;
    let prevEndDate: Date;

    if (activePeriod === 'Esta Semana') {
        prevStartDate = subWeeks(startDate, 1);
        if (isCurrentPeriod) {
            const elapsedDays = differenceInDays(todayMidnight, startMidnight);
            prevEndDate = addDays(prevStartDate, elapsedDays);
        } else {
            prevEndDate = subWeeks(endDate, 1);
        }
    } else if (activePeriod === 'Este Mes') {
        prevStartDate = startOfMonth(subMonths(startDate, 1));
        if (isCurrentPeriod) {
            const elapsedDays = differenceInDays(todayMidnight, startMidnight);
            prevEndDate = addDays(prevStartDate, elapsedDays);
            const prevMonthEnd = endOfMonth(prevStartDate);
            if (prevEndDate > prevMonthEnd) prevEndDate = prevMonthEnd;
        } else {
            prevEndDate = endOfMonth(prevStartDate);
        }
    } else if (activePeriod === 'Este Trimestre') {
        const prevFullEnd = subDays(startDate, 1);
        prevStartDate = startOfMonth(subMonths(prevFullEnd, 2));
        if (isCurrentPeriod) {
            const elapsedDays = differenceInDays(todayMidnight, startMidnight);
            prevEndDate = addDays(prevStartDate, elapsedDays);
        } else {
            prevEndDate = prevFullEnd;
        }
    } else if (activePeriod === 'Este Año') {
        prevStartDate = startOfYear(subYears(startDate, 1));
        if (isCurrentPeriod) {
            const elapsedDays = differenceInDays(todayMidnight, startMidnight);
            prevEndDate = addDays(prevStartDate, elapsedDays);
        } else {
            prevEndDate = endOfYear(prevStartDate);
        }
    } else {
        const totalDays = differenceInDays(endMidnight, startMidnight) + 1;
        if (isCurrentPeriod) {
            const elapsedDays = differenceInDays(todayMidnight, startMidnight) + 1;
            prevEndDate = subDays(startDate, 1);
            prevStartDate = subDays(prevEndDate, elapsedDays - 1);
        } else {
            prevEndDate = subDays(startDate, 1);
            prevStartDate = subDays(prevEndDate, totalDays - 1);
        }
    }

    return { prevStartDate, prevEndDate };
};

const formatComparisonRange = (start: Date, end: Date) => {
    if (start.getFullYear() === end.getFullYear()) {
        return `vs ${format(start, 'dd/MM')}–${format(end, 'dd/MM/yyyy')}`;
    }
    return `vs ${format(start, 'dd/MM/yyyy')}–${format(end, 'dd/MM/yyyy')}`;
};

const calculateRoundedPercentages = (
    items: { label: string; count: number; color?: string }[]
): { label: string; count: number; value: number; color: string }[] => {
    const total = items.reduce((acc, it) => acc + it.count, 0);
    if (total === 0) return [];

    const withRaw = items.map(it => {
        const raw = (it.count / total) * 100;
        const floor = Math.floor(raw);
        const remainder = raw - floor;
        return {
            ...it,
            raw,
            floor,
            remainder,
            value: floor,
            color: it.color || (it.label.toLowerCase().includes('material') ? 'bg-orange-500' : 'bg-blue-500')
        };
    });

    const sumFloors = withRaw.reduce((acc, it) => acc + it.floor, 0);
    const remaining = 100 - sumFloors;

    const sortedIndices = withRaw
        .map((it, idx) => ({ idx, remainder: it.remainder }))
        .sort((a, b) => b.remainder - a.remainder);

    for (let i = 0; i < remaining && i < sortedIndices.length; i++) {
        withRaw[sortedIndices[i].idx].value += 1;
    }

    return withRaw.map(({ label, count, value, color }) => ({
        label,
        count,
        value,
        color
    }));
};

const isActiveScheduledFromToday = (s: any, todayStart: Date): boolean => {
    if (s.status === 'completed' || s.status === 'suspended' || s.status === 'cancelled') return false;
    if (!s.surgery_date) return false;
    const sDate = parseLocalDate(s.surgery_date);
    return !!sDate && sDate >= todayStart;
};

const calculateDashboardMetrics = (
    surgeries: any[],
    ors: any[],
    holidaysList: string[],
    startDate: Date,
    endDate: Date
) => {
    const daysInRange = eachDayOfInterval({ start: startDate, end: endDate });
    const businessDays = daysInRange.filter(day => {
        const dateStr = format(day, 'yyyy-MM-dd');
        return !isWeekend(day) && !holidaysList.includes(dateStr);
    });
    const usefulDays = businessDays.length;
    const usefulMinutes = usefulDays * 810;

    const filteredSurgeries = surgeries.filter((s: any) => {
        if (!s.surgery_date) return false;
        const sDate = parseLocalDate(s.surgery_date);
        return sDate && sDate >= startDate && sDate <= endDate;
    });

    const total = filteredSurgeries.length;
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const completedList = filteredSurgeries.filter((s: any) => s.status === 'completed');
    const completedCount = completedList.length;
    const suspendedCount = filteredSurgeries.filter((s: any) => s.status === 'suspended').length;
    const cancelledCount = filteredSurgeries.filter((s: any) => s.status === 'cancelled').length;
    const activeScheduledList = filteredSurgeries.filter((s: any) => isActiveScheduledFromToday(s, todayStart));
    const effectiveExpectedCount = completedCount + activeScheduledList.length;

    const suspRate = total > 0 ? (suspendedCount / total) * 100 : 0;

    const orOccupancyData = ors.map(or => {
        const orSurgeries = completedList.filter((s: any) => {
            if (s.operating_room_id !== or.id || s.is_guardia === true) return false;
            const sDate = parseLocalDate(s.surgery_date);
            if (!sDate) return false;
            const dateStr = format(sDate, 'yyyy-MM-dd');
            return !isWeekend(sDate) && !holidaysList.includes(dateStr);
        });
        let usedMinutes = 0;
        orSurgeries.forEach((s: any) => {
            const actualStart = s.actual_start_time;
            const actualEnd = s.actual_end_time;
            if (actualStart && actualEnd) {
                const startM = parseTimeToMinutes(actualStart);
                const endM = parseTimeToMinutes(actualEnd);
                if (startM !== null && endM !== null) {
                    usedMinutes += Math.max(0, endM - startM);
                } else {
                    usedMinutes += (s.estimated_duration || 0);
                }
            } else {
                usedMinutes += (s.estimated_duration || 0);
            }
        });
        const value = usefulMinutes > 0 ? Math.round((usedMinutes / usefulMinutes) * 100) : 0;
        return { name: or.name, value, goal: 100, usedMinutes, usefulMinutes };
    });

    const avgOcc = orOccupancyData.length > 0
        ? Math.round(orOccupancyData.reduce((acc, curr) => acc + curr.value, 0) / orOccupancyData.length)
        : 0;

    const punctualityItems: Array<{
        id: string;
        date: string;
        orName: string;
        surgeonName: string;
        procedureName: string;
        scheduledTime: string;
        actualTime: string;
        delay: number;
        isPunctual: boolean;
    }> = [];

    businessDays.forEach(day => {
        const dateStr = format(day, 'yyyy-MM-dd');
        ors.forEach(or => {
            const daySurgeries = filteredSurgeries.filter((s: any) =>
                s.surgery_date === dateStr &&
                s.operating_room_id === or.id &&
                s.is_guardia !== true &&
                !!s.start_time
            );

            if (daySurgeries.length === 0) return;

            daySurgeries.sort((a: any, b: any) => (a.start_time || '').localeCompare(b.start_time || ''));

            const firstScheduled = daySurgeries[0];

            if (firstScheduled.status === 'completed' && firstScheduled.actual_start_time) {
                const schedM = parseTimeToMinutes(firstScheduled.start_time);
                const actualM = parseTimeToMinutes(firstScheduled.actual_start_time);
                if (schedM !== null && actualM !== null) {
                    const delay = Math.max(0, actualM - schedM);
                    punctualityItems.push({
                        id: firstScheduled.id,
                        date: dateStr,
                        orName: or.name,
                        surgeonName: firstScheduled.doctors?.full_name || 'Sin Asignar',
                        procedureName: firstScheduled.procedure_name || 'Sin especificar',
                        scheduledTime: firstScheduled.start_time,
                        actualTime: firstScheduled.actual_start_time,
                        delay,
                        isPunctual: delay <= PUNCTUALITY_TOLERANCE_MIN
                    });
                }
            }
        });
    });

    const punctTotal = punctualityItems.length;
    const punctCount = punctualityItems.filter(p => p.isPunctual).length;
    const punctRate = punctTotal > 0 ? (punctCount / punctTotal) * 100 : 0;
    const punctAvgDelay = punctTotal > 0
        ? Math.round(punctualityItems.reduce((acc, p) => acc + p.delay, 0) / punctTotal)
        : 0;

    return {
        totalPeriod: total,
        totalCompleted: completedCount,
        suspendedCount,
        cancelledCount,
        activeScheduledCount: activeScheduledList.length,
        effectiveExpected: effectiveExpectedCount,
        suspensionRate: suspRate,
        suspensionRateStr: `${suspRate.toFixed(1)}%`,
        avgOccupancy: avgOcc,
        avgOccupancyStr: `${avgOcc}%`,
        orOccupancyData,
        punctualityItems,
        punctualityRate: punctRate,
        punctualityRateStr: `${Math.round(punctRate)}%`,
        punctualityAvgDelay: punctAvgDelay,
        punctualityCount: punctTotal,
        hasData: total > 0 || usefulMinutes > 0,
        surgeries: filteredSurgeries,
        usefulMinutes
    };
};

const ResultsDashboard: React.FC = () => {
    const navigate = useNavigate();
    const { user } = useAuth();
    const [activeTab, setActiveTab] = useState<'surgeries' | 'nursing'>('surgeries');

    // --- State variables for caching raw database data ---
    const [rawOrs, setRawOrs] = useState<any[]>([]);
    const [rawSurgeries, setRawSurgeries] = useState<any[]>([]);
    const [rawAdmissions, setRawAdmissions] = useState<any[]>([]);
    const [currentPeriodSurgeries, setCurrentPeriodSurgeries] = useState<any[]>([]);

    // --- Card 1 (Volumen Quirúrgico) Filter States ---
    const [isLocalVolumen, setIsLocalVolumen] = useState(false);
    const [periodVolumen, setPeriodVolumen] = useState('Este Mes');
    const [customRangeVolumen, setCustomRangeVolumen] = useState({
        start: format(startOfMonth(new Date()), 'yyyy-MM-dd'),
        end: format(endOfMonth(new Date()), 'yyyy-MM-dd')
    });

    // --- Card 2 (Motivos de Suspensión) Filter States ---
    const [isLocalSuspensiones, setIsLocalSuspensiones] = useState(false);
    const [periodSuspensiones, setPeriodSuspensiones] = useState('Este Mes');
    const [customRangeSuspensiones, setCustomRangeSuspensiones] = useState({
        start: format(startOfMonth(new Date()), 'yyyy-MM-dd'),
        end: format(endOfMonth(new Date()), 'yyyy-MM-dd')
    });

    // --- Card 3 (Derivaciones) Filter States ---
    const [periodDerivaciones, setPeriodDerivaciones] = useState('Este Trimestre');

    // --- Card 4 (Operaciones por Cirujano) Filter States ---
    const [isLocalCirujanos, setIsLocalCirujanos] = useState(false);
    const [periodCirujanos, setPeriodCirujanos] = useState('Este Mes');
    const [customRangeCirujanos, setCustomRangeCirujanos] = useState({
        start: format(startOfMonth(new Date()), 'yyyy-MM-dd'),
        end: format(endOfMonth(new Date()), 'yyyy-MM-dd')
    });

    // --- Card 5 (Inteligencia Predictiva) Filter States ---
    const [isLocalPredictiva, setIsLocalPredictiva] = useState(false);
    const [periodPredictiva, setPeriodPredictiva] = useState('Este Mes');
    const [customRangePredictiva, setCustomRangePredictiva] = useState({
        start: format(startOfMonth(new Date()), 'yyyy-MM-dd'),
        end: format(endOfMonth(new Date()), 'yyyy-MM-dd')
    });

    // --- Card 6 (Casuística por Procedimiento) Filter States ---
    const [isLocalCasuistica, setIsLocalCasuistica] = useState(false);
    const [periodCasuistica, setPeriodCasuistica] = useState('Este Mes');
    const [customRangeCasuistica, setCustomRangeCasuistica] = useState({
        start: format(startOfMonth(new Date()), 'yyyy-MM-dd'),
        end: format(endOfMonth(new Date()), 'yyyy-MM-dd')
    });
    const [period, setPeriod] = useState('Este Mes');
    const [referenceDate, setReferenceDate] = useState(new Date());
    const [globalCustomRange, setGlobalCustomRange] = useState({
        start: format(startOfMonth(new Date()), 'yyyy-MM-dd'),
        end: format(endOfMonth(new Date()), 'yyyy-MM-dd')
    });

    const [loading, setLoading] = useState(true);
    const [stats, setStats] = useState({
        totalCompleted: 0,
        suspensionRate: '0%',
        avgOccupancy: '0%',
        totalPeriod: 0,
        effectiveExpected: 0,
        activeScheduledCount: 0,
        suspendedCount: 0,
        cancelledCount: 0,
        punctualityRate: '0%',
        punctualityAvgDelay: 0,
        punctualityCount: 0
    });
    const [predictiveStats, setPredictiveStats] = useState<{
        topDeviations: { name: string, avg: number, max: number, count: number, doctors: any[], avg_total_time?: number, code?: string, relatedCodes?: string[] }[],
        allDeviations: { name: string, avg: number, max: number, count: number, doctors: any[], avg_total_time: number, code: string, relatedCodes: string[] }[],
        accuracyData: { label: string, estimated: number, actual: number, deviation: number, date?: string, fullProcedure?: string }[],
        avgDeviation: number
    }>({
        topDeviations: [],
        allDeviations: [],
        accuracyData: [],
        avgDeviation: 0
    });
    const [orOccupancy, setOrOccupancy] = useState<{ name: string, value: number, goal: number }[]>([]);
    const [suspensionReasons, setSuspensionReasons] = useState<{ label: string, value: number, count: number, color: string }[]>([]);
    const [efficiencyData, setEfficiencyData] = useState<any[]>([]);
    const [chartMode, setChartMode] = useState<'Occupancy' | 'Volume'>('Volume');
    const [casuistryMode, setCasuistryMode] = useState<'Frecuencia' | 'Relacion'>('Frecuencia');
    const [casuistryPage, setCasuistryPage] = useState<number>(0);
    const [volumeData, setVolumeData] = useState<{ label: string, value: number, isCurrent: boolean }[]>([]);

    const [selectedDocDetails, setSelectedDocDetails] = useState<{ doctor: string, surgeries: any[] } | null>(null);
    const [selectedProcedureDetails, setSelectedProcedureDetails] = useState<{ name: string, code: string, doctors: any[], avgDuration?: number, relatedCodes?: string[] } | null>(null);

    // --- Referral Stats State ---
    const [referralData, setReferralData] = useState<any[]>([]);
    const [referringDoctorsList, setReferringDoctorsList] = useState<{ id: string, name: string }[]>([]);
    const [procedureCasuistry, setProcedureCasuistry] = useState<{ name: string, count: number, percentage: number, code?: string, avgDuration?: number, doctors?: any[] }[]>([]);
    const [selectedReferrerId, setSelectedReferrerId] = useState<string>('');
    const [referralDateRange, setReferralDateRange] = useState({
        start: format(subMonths(new Date(), 6), 'yyyy-MM-dd'),
        end: format(new Date(), 'yyyy-MM-dd')
    });
    const [isReferralFilterIndependent, setIsReferralFilterIndependent] = useState(false);
    const [referralSummaryMode, setReferralSummaryMode] = useState<'Referring' | 'Receiving'>('Referring');
    const [targetSurgeonStats, setTargetSurgeonStats] = useState<{ name: string, count: number, percentage: number, surgeries: any[] }[]>([]);
    const [selectedReferralGroup, setSelectedReferralGroup] = useState<{ title: string, surgeries: any[] } | null>(null);
    const [holidays, setHolidays] = useState<string[]>([]);
    const [missingHolidayYears, setMissingHolidayYears] = useState<number[]>([]);
    const [showAllProceduresModal, setShowAllProceduresModal] = useState(false);
    const [procedureSearchQuery, setProcedureSearchQuery] = useState('');

    // --- Modal de Cirugías Contempladas y Diferencia (Planificadas vs Realizadas) ---
    const [volumeModalOpen, setVolumeModalOpen] = useState(false);
    const [volumeModalFilter, setVolumeModalFilter] = useState<'all' | 'completed' | 'effective' | 'difference'>('all');
    const [volumeModalSearch, setVolumeModalSearch] = useState('');

    // --- Modal de Puntualidad del Primer Turno ---
    const [punctualityModalOpen, setPunctualityModalOpen] = useState(false);
    const [punctualityModalSearch, setPunctualityModalSearch] = useState('');

    const exportVolumeSurgeriesToExcel = (surgeriesList: any[], filterType: string) => {
        if (!surgeriesList.length) return;
        const exportData = surgeriesList.map(s => {
            const or = rawOrs.find(o => o.id === s.operating_room_id);
            const mappedStatus = s.status === 'completed'
                ? 'Realizada'
                : s.status === 'suspended'
                    ? 'Suspendida'
                    : s.status === 'cancelled'
                        ? 'Cancelada'
                        : 'Programada';
            return {
                "Fecha": s.surgery_date ? format(new Date(s.surgery_date + 'T12:00:00'), 'dd/MM/yyyy') : 'N/A',
                "Paciente": s.patients?.full_name || 'Desconocido',
                "Cirujano": s.doctors?.full_name || 'Sin Asignar',
                "Especialidad": s.doctors?.specialty || 'General',
                "Procedimiento": s.procedure_name || 'Sin especificar',
                "Quirófano": or ? or.name : 'Sin asignar',
                "Estado": mappedStatus,
                "Motivo Suspensión": s.suspension_reason || '',
                "Hora Inicio": s.actual_start_time || '',
                "Hora Fin": s.actual_end_time || '',
                "Duración Estimada (min)": s.estimated_duration || 0
            };
        });

        const ws = XLSX.utils.json_to_sheet(exportData);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, "Cirugías");
        XLSX.writeFile(wb, `Cirugias_${filterType}_${format(new Date(), 'yyyy-MM-dd')}.xlsx`);
    };

    const exportPunctualityToExcel = (items?: any[]) => {
        const targetList = Array.isArray(items) && items.length > 0 
            ? items 
            : ((card1Data?.metrics || globalStats)?.punctualityItems || []);
        if (!targetList.length) return;
        const exportData = targetList.map(p => ({
            "Fecha": p.date ? format(new Date(p.date + 'T12:00:00'), 'dd/MM/yyyy') : 'N/A',
            "Quirófano": p.orName,
            "Cirujano": p.surgeonName,
            "Procedimiento": p.procedureName,
            "Hora Programada": p.scheduledTime,
            "Hora Real": p.actualTime,
            "Demora (min)": p.delay,
            "Estado": p.isPunctual ? 'Puntual' : 'Demorado'
        }));

        const ws = XLSX.utils.json_to_sheet(exportData);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, "Puntualidad");
        XLSX.writeFile(wb, `Puntualidad_Primer_Turno_${period.replace(/\s+/g, '_')}_${format(new Date(), 'yyyy-MM-dd')}.xlsx`);
    };

    const exportCasuistryToExcel = () => {
        if (!procedureCasuistry.length) return;
        const exportData = procedureCasuistry.map(p => ({
            "Procedimiento": p.name,
            "Código Nomenclador": (p as any).code || '-',
            "Cantidad de Cirugías": p.count,
            "Tiempo Promedio (min)": (p as any).avgDuration || 0,
            "Participación (%)": p.percentage
        }));
        
        const ws = XLSX.utils.json_to_sheet(exportData);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, "Casuística");
        
        ws['!cols'] = [
            { wch: 60 },
            { wch: 20 },
            { wch: 20 },
            { wch: 20 },
            { wch: 15 }
        ];

        XLSX.writeFile(wb, `Casuistica_Cirugias_${format(new Date(), 'yyyy-MM-dd')}.xlsx`);
    };
    const [drillDownProcedure, setDrillDownProcedure] = useState<any>(null);

    const handleChartClick = (data: any) => {
        if (!data || !data.date) return;
        const clickedDate = data.date;

        if (period === 'Este Año' || period === 'Este Trimestre') {
            setPeriod('Este Mes');
            setReferenceDate(clickedDate);
        } else if (period === 'Este Mes' || (period === 'Personalizado' && differenceInDays(parseLocalDate(globalCustomRange.end)!, parseLocalDate(globalCustomRange.start)!) > 60)) {
            setPeriod('Esta Semana');
            setReferenceDate(clickedDate);
        }
    };

    const handleBackToToday = () => {
        setReferenceDate(new Date());
        setPeriod('Este Mes');
    };

    const loadHolidaysForYears = async (targetYears: number[]) => {
        try {
            const missing: number[] = [];
            const holidayDatesSet = new Set<string>();

            // 1. Fuente principal: tabla quirofano.calendar_holidays (nacional only)
            const { data: dbHolidays, error } = await supabase
                .from('calendar_holidays')
                .select('date, holiday_type, is_recurring_yearly')
                .eq('holiday_type', 'nacional');

            const dbRows = (!error && dbHolidays) ? dbHolidays : [];

            for (const year of targetYears) {
                let yearHasRows = false;

                dbRows.forEach((row: any) => {
                    if (row.is_recurring_yearly && row.date) {
                        const projected = `${year}-${row.date.substring(5, 10)}`;
                        holidayDatesSet.add(projected);
                        yearHasRows = true;
                    } else if (row.date && row.date.startsWith(`${year}-`)) {
                        holidayDatesSet.add(row.date);
                        yearHasRows = true;
                    }
                });

                // Fallback: si para algún año la tabla no tiene filas, pedir ese año a la API y cachear
                if (!yearHasRows) {
                    const cacheKey = `holidays_argentinadatos_${year}`;
                    let foundInCache = false;
                    try {
                        const cached = localStorage.getItem(cacheKey);
                        if (cached) {
                            const parsed = JSON.parse(cached);
                            if (Array.isArray(parsed) && parsed.length > 0) {
                                parsed.forEach((d: string) => holidayDatesSet.add(d));
                                foundInCache = true;
                            }
                        }
                    } catch (_) {}

                    if (!foundInCache) {
                        try {
                            const resp = await fetch(`https://api.argentinadatos.com/v1/feriados/${year}`);
                            if (resp.ok) {
                                const data = await resp.json();
                                if (Array.isArray(data) && data.length > 0) {
                                    const dates = data.map((h: any) => h.fecha).filter(Boolean);
                                    localStorage.setItem(cacheKey, JSON.stringify(dates));
                                    dates.forEach((d: string) => holidayDatesSet.add(d));
                                } else {
                                    missing.push(year);
                                }
                            } else {
                                missing.push(year);
                            }
                        } catch (e) {
                            console.warn(`Error al consultar feriados para el año ${year}:`, e);
                            missing.push(year);
                        }
                    }
                }
            }

            setHolidays(Array.from(holidayDatesSet));
            setMissingHolidayYears(missing);
        } catch (err) {
            console.error('Error fetching holidays:', err);
        }
    };

    useEffect(() => {
        const { startDate, endDate } = getPeriodDates(period, referenceDate, globalCustomRange);
        const { prevStartDate, prevEndDate } = getPreviousPeriodDates(period, startDate, endDate);
        const years = Array.from(new Set([
            startDate.getFullYear(),
            endDate.getFullYear(),
            prevStartDate.getFullYear(),
            prevEndDate.getFullYear(),
            new Date().getFullYear()
        ])).sort();
        loadHolidaysForYears(years);
    }, [period, referenceDate, globalCustomRange]);

    useEffect(() => {
        if (user?.role === 'Medico') {
            navigate('/surgeries');
            return;
        }
        fetchRawData();
    }, [user, navigate]);

    // --- Inline Component helper for Card Local Filter Controls ---
    const renderCardFilterControls = (
        isLocal: boolean, 
        setIsLocal: (val: boolean) => void, 
        localPeriod: string, 
        setLocalPeriod: (val: string) => void, 
        localCustomRange: { start: string, end: string }, 
        setLocalCustomRange: (val: { start: string, end: string }) => void,
        isDark?: boolean
    ) => {
        const bgContainer = isDark ? 'bg-slate-800/50 border-slate-700/50' : 'bg-slate-50 border-slate-100';
        const textLabel = isDark ? 'text-slate-300' : 'text-slate-500';
        const bgInput = isDark ? 'bg-slate-800 border-slate-700 text-white' : 'bg-white border-slate-200 text-slate-700';
        return (
            <div className={`flex flex-col sm:flex-row sm:items-center gap-3 p-2 rounded-xl border mt-2 ${bgContainer}`}>
                <div className="flex items-center gap-2">
                    <label className="relative inline-flex items-center cursor-pointer">
                        <input 
                            type="checkbox" 
                            checked={isLocal} 
                            onChange={(e) => setIsLocal(e.target.checked)} 
                            className="sr-only peer" 
                        />
                        <div className="w-7 h-4 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-3 after:w-3 after:transition-all peer-checked:bg-indigo-600"></div>
                        <span className={`ml-1.5 text-[9px] font-black uppercase ${textLabel}`}>Filtro Local</span>
                    </label>
                </div>
                {isLocal && (
                    <div className="flex flex-wrap items-center gap-2 animate-in fade-in duration-200">
                        <select
                            value={localPeriod}
                            onChange={(e) => setLocalPeriod(e.target.value)}
                            className={`rounded-lg px-2 py-0.5 text-[10px] font-bold focus:outline-none ${bgInput}`}
                        >
                            {['Esta Semana', 'Este Mes', 'Este Trimestre', 'Este Año', 'Personalizado'].map(p => (
                                <option key={p} value={p} className={isDark ? 'bg-slate-800 text-white' : ''}>{p}</option>
                            ))}
                        </select>
                        {localPeriod === 'Personalizado' && (
                            <div className="flex items-center gap-1">
                                <input
                                    type="date"
                                    value={localCustomRange.start}
                                    onChange={(e) => setLocalCustomRange({ ...localCustomRange, start: e.target.value })}
                                    className={`rounded-lg px-1.5 py-0.5 text-[9px] font-bold ${bgInput}`}
                                />
                                <span className="text-[9px] font-bold text-slate-400">a</span>
                                <input
                                    type="date"
                                    value={localCustomRange.end}
                                    onChange={(e) => setLocalCustomRange({ ...localCustomRange, end: e.target.value })}
                                    className={`rounded-lg px-1.5 py-0.5 text-[9px] font-bold ${bgInput}`}
                                />
                            </div>
                        )}
                    </div>
                )}
            </div>
        );
    };

    // --- Fetch Raw Data once (or when user changes) ---
    const fetchRawData = async (forceRefresh = false) => {
        if (!forceRefresh && resultsDashboardCache) {
            setRawOrs(resultsDashboardCache.rawOrs);
            setRawSurgeries(resultsDashboardCache.rawSurgeries);
            setRawAdmissions(resultsDashboardCache.rawAdmissions);
            setLoading(false);
            if (Date.now() - resultsDashboardCache.timestamp < 30000) {
                return;
            }
        } else {
            setLoading(true);
        }

        try {
            const twoYearsAgoStr = format(subYears(new Date(), 2), 'yyyy-MM-dd');

            const twoYearsAgoStartOfYearStr = format(startOfYear(subYears(new Date(), 2)), 'yyyy-MM-dd');

            // Parallel execution with pagination helper to bypass Supabase 1000-row limit
            const fetchAllSurgeries = async () => {
                let allSurgeries: any[] = [];
                let from = 0;
                const batchSize = 1000;
                while (true) {
                    const { data, error } = await supabase
                        .from('surgeries')
                        .select(`
                            id,
                            status, 
                            suspension_reason, 
                            operating_room_id,
                            estimated_duration,
                            surgery_date,
                            start_time,
                            is_guardia,
                            is_ambulatory,
                            procedure_name,
                            doctor_id,
                            patient_id,
                            actual_start_time,
                            actual_end_time,
                            operating_rooms!operating_room_id (
                                is_ambulatory
                            ),
                            doctors!doctor_id (
                                full_name,
                                specialty
                            ),
                            patients!patient_id (
                                full_name
                            ),
                            referring_doctor_id,
                            referring_doctor:doctors!referring_doctor_id (
                                full_name
                            )
                        `)
                        .gte('surgery_date', twoYearsAgoStartOfYearStr)
                        .order('id')
                        .range(from, from + batchSize - 1);
                    if (error) throw error;
                    if (!data || data.length === 0) break;
                    allSurgeries = allSurgeries.concat(data);
                    if (data.length < batchSize) break;
                    from += batchSize;
                }
                return allSurgeries;
            };

            const fetchAllAdmissions = async () => {
                let allAdmissions: any[] = [];
                let from = 0;
                const batchSize = 1000;
                while (true) {
                    const { data, error } = await supabase
                        .from('hospital_admissions')
                        .select('patient_id, check_in, check_out')
                        .not('check_out', 'is', null)
                        .gte('check_in', twoYearsAgoStr)
                        .range(from, from + batchSize - 1);
                    if (error) throw error;
                    if (!data || data.length === 0) break;
                    allAdmissions = allAdmissions.concat(data);
                    if (data.length < batchSize) break;
                    from += batchSize;
                }
                return allAdmissions;
            };

            const [orRes, surgeriesData, admissionsData] = await Promise.all([
                supabase
                    .from('operating_rooms')
                    .select('id, name, daily_goal')
                    .eq('active', true),
                fetchAllSurgeries(),
                fetchAllAdmissions()
            ]);

            if (orRes.error) throw orRes.error;

            const orsData = orRes.data || [];

            setRawOrs(orsData);
            setRawSurgeries(surgeriesData);
            setRawAdmissions(admissionsData);

            resultsDashboardCache = {
                rawOrs: orsData,
                rawSurgeries: surgeriesData,
                rawAdmissions: admissionsData,
                timestamp: Date.now()
            };

        } catch (err) {
            console.error('Error fetching raw results:', err);
        } finally {
            setLoading(false);
        }
    };

    // --- Consistencia de cirugías enriquecidas (C.1) ---
    const admissionsMap = useMemo(() => {
        const map: Record<string, any[]> = {};
        rawAdmissions.forEach(adm => {
            if (adm.patient_id) {
                if (!map[adm.patient_id]) map[adm.patient_id] = [];
                map[adm.patient_id].push(adm);
            }
        });
        return map;
    }, [rawAdmissions]);

    const enrichedSurgeries = useMemo(() => {
        const todayStr = getTodayBuenosAires();
        return rawSurgeries.map((s: any) => enrichSurgeryStatus(s, admissionsMap, todayStr));
    }, [rawSurgeries, admissionsMap]);

    // --- Reactively calculate global KPIs ---
    const globalStats = useMemo(() => {
        const { startDate, endDate } = getPeriodDates(period, referenceDate, globalCustomRange);
        return calculateDashboardMetrics(enrichedSurgeries, rawOrs, holidays, startDate, endDate);
    }, [enrichedSurgeries, rawOrs, period, referenceDate, globalCustomRange, holidays]);

    // --- Reactively calculate Card 1 (Volumen Quirúrgico) ---
    const card1Data = useMemo(() => {
        const { startDate, endDate } = isLocalVolumen 
            ? getPeriodDates(periodVolumen, new Date(), customRangeVolumen)
            : getPeriodDates(period, referenceDate, globalCustomRange);

        const metrics = calculateDashboardMetrics(
            enrichedSurgeries,
            rawOrs,
            holidays,
            startDate,
            endDate
        );

        let volumeInterval = [];
        let displayFormat = 'MMM';
        let checkSamefn = isSameMonth;
        const activePeriod = isLocalVolumen ? periodVolumen : period;

        if (activePeriod === 'Esta Semana') {
            volumeInterval = eachDayOfInterval({ start: startDate, end: endDate });
            displayFormat = 'dd/MM';
            checkSamefn = isSameDay;
        } else if (activePeriod === 'Este Mes') {
            volumeInterval = eachDayOfInterval({ start: startDate, end: endDate });
            displayFormat = 'dd/MM';
            checkSamefn = isSameDay;
        } else if (activePeriod === 'Este Trimestre') {
            volumeInterval = eachMonthOfInterval({ start: startDate, end: endDate });
            displayFormat = 'MMM';
            checkSamefn = isSameMonth;
        } else if (activePeriod === 'Este Año') {
            volumeInterval = eachMonthOfInterval({ start: startDate, end: endDate });
            displayFormat = 'MMM';
            checkSamefn = isSameMonth;
        } else {
            const diffDays = differenceInDays(endDate, startDate);
            if (diffDays <= 60) {
                volumeInterval = eachDayOfInterval({ start: startDate, end: endDate });
                displayFormat = 'dd/MM';
                checkSamefn = isSameDay;
            } else {
                volumeInterval = eachMonthOfInterval({ start: startOfMonth(startDate), end: endDate });
                displayFormat = 'MMM';
                checkSamefn = isSameMonth;
            }
        }

        const processedVolume = volumeInterval.map(date => {
            const count = enrichedSurgeries.filter((s: any) => {
                if (!s.surgery_date || s.status !== 'completed') return false;
                const sDate = parseLocalDate(s.surgery_date);
                return sDate && checkSamefn(sDate, date);
            }).length;

            return {
                label: format(date, displayFormat, { locale: es }),
                value: count,
                isCurrent: checkSamefn(date, new Date()),
                date: date
            };
        });

        return {
            volumeData: processedVolume,
            orOccupancy: metrics.orOccupancyData,
            stats: {
                totalCompleted: metrics.totalCompleted,
                suspensionRate: metrics.suspensionRateStr,
                avgOccupancy: metrics.avgOccupancyStr,
                totalPeriod: metrics.totalPeriod,
                effectiveExpected: metrics.effectiveExpected,
                activeScheduledCount: metrics.activeScheduledCount,
                suspendedCount: metrics.suspendedCount,
                cancelledCount: metrics.cancelledCount,
                punctualityRate: metrics.punctualityRateStr,
                punctualityAvgDelay: metrics.punctualityAvgDelay,
                punctualityCount: metrics.punctualityCount
            },
            punctualityItems: metrics.punctualityItems,
            surgeries: metrics.surgeries
        };
    }, [enrichedSurgeries, rawOrs, isLocalVolumen, periodVolumen, customRangeVolumen, period, referenceDate, globalCustomRange, holidays]);

    // --- Reactively calculate Card 2 (Motivos de Suspensión) ---
    const card2Data = useMemo(() => {
        const { startDate, endDate } = isLocalSuspensiones
            ? getPeriodDates(periodSuspensiones, new Date(), customRangeSuspensiones)
            : getPeriodDates(period, referenceDate, globalCustomRange);

        const filtered = enrichedSurgeries.filter((s: any) => {
            if (!s.surgery_date) return false;
            const sDate = parseLocalDate(s.surgery_date);
            return sDate && sDate >= startDate && sDate <= endDate;
        });

        const suspendedList = filtered.filter((s: any) => s.status === 'suspended');

        const countsByReason = suspendedList.reduce((acc: Record<string, number>, s: any) => {
            const reason = (s.suspension_reason || 'Sin motivo especificado').trim();
            acc[reason] = (acc[reason] || 0) + 1;
            return acc;
        }, {});

        const items = Object.entries(countsByReason).map(([label, count]) => ({
            label,
            count
        })).sort((a, b) => b.count - a.count);

        return calculateRoundedPercentages(items);
    }, [enrichedSurgeries, isLocalSuspensiones, periodSuspensiones, customRangeSuspensiones, period, referenceDate, globalCustomRange]);

    // --- Reactively calculate Card 3 (Derivaciones) ---
    const card3Data = useMemo(() => {
        let referralStartDate = new Date();
        let referralEndDate = new Date();

        if (isReferralFilterIndependent) {
            const { startDate, endDate } = getPeriodDates(periodDerivaciones, new Date(), { start: referralDateRange.start, end: referralDateRange.end });
            referralStartDate = startDate;
            referralEndDate = endDate;
        } else {
            const { startDate, endDate } = getPeriodDates(period, referenceDate, globalCustomRange);
            referralStartDate = startDate;
            referralEndDate = endDate;
        }

        const referrals = enrichedSurgeries.filter((s: any) => {
            if (!s.referring_doctor_id || !s.surgery_date) return false;
            if (s.referring_doctor_id === s.doctor_id) return false;
            const sDate = parseLocalDate(s.surgery_date);
            return sDate && sDate >= referralStartDate && sDate <= referralEndDate;
        });

        const uniqueReferrers = Array.from(new Set(referrals.map((s: any) => s.referring_doctor_id)))
            .map(id => {
                const s = referrals.find((r: any) => r.referring_doctor_id === id);
                return {
                    id: id,
                    name: (s?.referring_doctor?.full_name || 'Desconocido').trim().replace(/\s+/g, ' ')
                };
            }).sort((a, b) => a.name.localeCompare(b.name));

        return { referrals, uniqueReferrers, startDate: referralStartDate, endDate: referralEndDate };
    }, [enrichedSurgeries, isReferralFilterIndependent, periodDerivaciones, referralDateRange, period, referenceDate, globalCustomRange]);

    // --- Reactively calculate Card 4 (Operaciones por Cirujano) ---
    const card4Data = useMemo(() => {
        const { startDate, endDate } = isLocalCirujanos
            ? getPeriodDates(periodCirujanos, new Date(), customRangeCirujanos)
            : getPeriodDates(period, referenceDate, globalCustomRange);

        const filtered = enrichedSurgeries.filter((s: any) => {
            if (!s.surgery_date) return false;
            const sDate = parseLocalDate(s.surgery_date);
            return sDate && sDate >= startDate && sDate <= endDate;
        });

        const doctorStats = {};
        filtered.forEach((s: any) => {
            if (!s.doctor_id || !s.doctors) return;
            const docName = s.doctors.full_name || 'Desconocido';
            const specialty = s.doctors.specialty || 'General';

            if (!doctorStats[s.doctor_id]) {
                doctorStats[s.doctor_id] = {
                    doctor: docName,
                    specialty: specialty,
                    totalScheduled: 0,
                    totalPerformed: 0,
                    totalDuration: 0,
                    surgeries: []
                };
            }

            doctorStats[s.doctor_id].totalScheduled += 1;
            doctorStats[s.doctor_id].surgeries.push(s);

            if (s.status === 'completed') {
                doctorStats[s.doctor_id].totalPerformed += 1;
            }
            doctorStats[s.doctor_id].totalDuration += (s.estimated_duration || 0);
        });

        const processedEfficiency = Object.values(doctorStats).map((doc: any) => ({
            doctor: doc.doctor,
            specialty: doc.specialty,
            scheduled: doc.totalScheduled,
            performed: doc.totalPerformed,
            avgTime: doc.totalScheduled > 0 ? `${Math.round(doc.totalDuration / doc.totalScheduled)} min` : '0 min',
            performance: Math.min(5, Math.ceil(doc.totalPerformed / 5)),
            surgeries: doc.surgeries
        })).sort((a, b) => b.performed - a.performed);

        return processedEfficiency;
    }, [enrichedSurgeries, isLocalCirujanos, periodCirujanos, customRangeCirujanos, period, referenceDate, globalCustomRange]);

    // --- Reactively calculate Card 5 (Inteligencia Predictiva) ---
    const card5Data = useMemo(() => {
        const { startDate, endDate } = isLocalPredictiva
            ? getPeriodDates(periodPredictiva, new Date(), customRangePredictiva)
            : getPeriodDates(period, referenceDate, globalCustomRange);

        const predictiveList = enrichedSurgeries.filter((s: any) => {
            if (s.status !== 'completed' || !s.actual_start_time || !s.actual_end_time) return false;
            const sDate = parseLocalDate(s.surgery_date);
            if (!sDate || sDate < startDate || sDate > endDate) return false;
            const { code } = extractProcedureCodeAndName(s.procedure_name || '');
            return !!code;
        });

        const deviationsByProcedure: Record<string, any> = {};

        predictiveList.forEach((s: any) => {
            const [startH, startM] = s.actual_start_time.split(':').map(Number);
            const [endH, endM] = s.actual_end_time.split(':').map(Number);
            const actualDuration = (endH * 60 + endM) - (startH * 60 + startM);
            const deviation = actualDuration - (s.estimated_duration || 0);

            const { code: rawCode, cleanName } = extractProcedureCodeAndName(s.procedure_name || '');
            if (!rawCode) return;

            let code = rawCode;
            let displayProcedureName = cleanName;

            const normalizedCode = normalizeCode(rawCode);
            const mapped = normalizedNomencladorMapping[normalizedCode];
            if (mapped) {
                code = mapped;
                if (nomencladorMapping.descriptions[code]) {
                    displayProcedureName = nomencladorMapping.descriptions[code];
                }
            }

            if (!deviationsByProcedure[code]) {
                deviationsByProcedure[code] = { 
                    name: displayProcedureName, 
                    code: code, 
                    total: 0, 
                    count: 0, 
                    max: 0,
                    doctors: {} as Record<string, any>,
                    surgeries: []
                };
            }

            const procStats = deviationsByProcedure[code];
            procStats.total += deviation;
            procStats.count += 1;
            procStats.max = Math.max(procStats.max, deviation);

            if (s.doctor_id && s.doctors) {
                const docId = s.doctor_id;
                const docName = s.doctors.full_name || 'Desconocido';
                
                if (!procStats.doctors[docId]) {
                    procStats.doctors[docId] = { name: docName, total: 0, count: 0 };
                }
                procStats.doctors[docId].total += actualDuration;
                procStats.doctors[docId].count += 1;
            }

            procStats.surgeries.push({
                id: s.id,
                patient_name: s.patients?.full_name || 'N/A',
                doctor_name: s.doctors?.full_name || 'N/A',
                date: s.surgery_date,
                actual_duration: actualDuration,
                estimated_duration: s.estimated_duration || 0,
                deviation: deviation
            });
        });

        const allDeviations = Object.entries(deviationsByProcedure)
            .map(([code, stats]: [string, any]) => {
                const relatedCodes = Object.entries(nomencladorMapping.mapping)
                    .filter(([orig, unified]) => unified === code)
                    .map(([orig]) => orig);
                
                const allRelated = relatedCodes.length > 0 ? relatedCodes : [code];

                return {
                    name: stats.name,
                    code: stats.code,
                    relatedCodes: allRelated,
                    avg: Math.round(stats.total / stats.count),
                    avg_total_time: Math.round((Object.values(stats.doctors).reduce((acc: number, d: any) => acc + d.total, 0) as number) / stats.count),
                    max: stats.max,
                    count: stats.count,
                    doctors: Object.values(stats.doctors).map((d: any) => ({
                        name: d.name,
                        avg: Math.round(d.total / d.count),
                        count: d.count
                    })).sort((a: any, b: any) => b.count - a.count),
                    surgeries: stats.surgeries.sort((a: any, b: any) => new Date(b.date).getTime() - new Date(a.date).getTime())
                };
            })
            .filter((d: any) => d.count >= 1) 
            .sort((a: any, b: any) => b.avg - a.avg);

        const topDeviations = allDeviations.slice(0, 5);

        const accuracyData = [...predictiveList]
            .sort((a, b) => new Date(a.surgery_date).getTime() - new Date(b.surgery_date).getTime())
            .map((s: any) => {
                const [startH, startM] = s.actual_start_time.split(':').map(Number);
                const [endH, endM] = s.actual_end_time.split(':').map(Number);
                const actual = (endH * 60 + endM) - (startH * 60 + startM);
                const { cleanName } = extractProcedureCodeAndName(s.procedure_name || '');
                return {
                    label: cleanName || 'Cirugía',
                    fullProcedure: s.procedure_name || 'Sin nombre',
                    date: s.surgery_date ? format(new Date(s.surgery_date + 'T12:00:00'), 'dd/MM') : 'N/A',
                    estimated: s.estimated_duration || 0,
                    actual: actual,
                    deviation: actual - (s.estimated_duration || 0)
                };
            }).slice(-10);

        return {
            topDeviations,
            allDeviations,
            accuracyData,
            avgDeviation: predictiveList.length > 0
                ? Math.round(predictiveList.reduce((acc, s) => {
                    const [sh, sm] = s.actual_start_time.split(':').map(Number);
                    const [eh, em] = s.actual_end_time.split(':').map(Number);
                    return acc + ((eh * 60 + em) - (sh * 60 + sm) - (s.estimated_duration || 0));
                }, 0) / predictiveList.length)
                : 0
        };
    }, [enrichedSurgeries, isLocalPredictiva, periodPredictiva, customRangePredictiva, period, referenceDate, globalCustomRange]);

    // --- Reactively calculate Card 6 (Casuística por Procedimiento) ---
    const card6Data = useMemo(() => {
        const { startDate, endDate } = isLocalCasuistica
            ? getPeriodDates(periodCasuistica, new Date(), customRangeCasuistica)
            : getPeriodDates(period, referenceDate, globalCustomRange);

        const filtered = enrichedSurgeries.filter((s: any) => {
            if (!s.surgery_date) return false;
            const sDate = parseLocalDate(s.surgery_date);
            return sDate && sDate >= startDate && sDate <= endDate;
        });

        const procedureStats: Record<string, any> = {};
        
        const listWithNomenclator = filtered.filter((s: any) => {
            if (s.status !== 'completed') return false;
            const { code } = extractProcedureCodeAndName(s.procedure_name || '');
            return !!code;
        });
        
        const totalForCasuistry = listWithNomenclator.length;

        listWithNomenclator.forEach((s: any) => {
            const { code: rawCode, cleanName } = extractProcedureCodeAndName(s.procedure_name || '');
            
            let unifiedCode = rawCode;
            let displayProcedureName = cleanName;

            const normalizedCode = normalizeCode(rawCode);
            const mapped = normalizedNomencladorMapping[normalizedCode];
            if (mapped) {
                unifiedCode = mapped;
                if (nomencladorMapping.descriptions[unifiedCode]) {
                    displayProcedureName = nomencladorMapping.descriptions[unifiedCode];
                }
            }

            if (!procedureStats[unifiedCode]) {
                procedureStats[unifiedCode] = { name: displayProcedureName, count: 0, totalDuration: 0, doctors: {} as Record<string, any> };
            }

            procedureStats[unifiedCode].count += 1;

            let duration = 0;
            if (s.actual_start_time && s.actual_end_time) {
                const [startH, startM] = s.actual_start_time.split(':').map(Number);
                const [endH, endM] = s.actual_end_time.split(':').map(Number);
                duration = (endH * 60 + endM) - (startH * 60 + startM);
            } else {
                duration = s.estimated_duration || 0;
            }
            procedureStats[unifiedCode].totalDuration += duration;

            if (s.doctor_id && s.doctors) {
                const docId = s.doctor_id;
                const docName = s.doctors.full_name || 'Desconocido';
                if (!procedureStats[unifiedCode].doctors[docId]) {
                    procedureStats[unifiedCode].doctors[docId] = { name: docName, count: 0, totalDuration: 0 };
                }
                procedureStats[unifiedCode].doctors[docId].count += 1;
                procedureStats[unifiedCode].doctors[docId].totalDuration += duration;
            }
        });

        const processedCasuistry = Object.entries(procedureStats)
            .map(([code, data]) => ({
                code,
                name: data.name,
                count: data.count,
                avgDuration: Math.round(data.totalDuration / data.count),
                percentage: totalForCasuistry > 0 ? Math.round((data.count / totalForCasuistry) * 100) : 0,
                doctors: Object.values(data.doctors).map((d: any) => ({
                    name: d.name,
                    count: d.count,
                    avg: Math.round(d.totalDuration / d.count)
                })).sort((a, b) => b.count - a.count)
            }))
            .sort((a, b) => b.count - a.count);

        return processedCasuistry;
    }, [enrichedSurgeries, isLocalCasuistica, periodCasuistica, customRangeCasuistica, period, referenceDate, globalCustomRange]);

    // --- Sync computed data with states used in JSX ---
    useEffect(() => {
        setStats(globalStats);
    }, [globalStats]);

    useEffect(() => {
        setVolumeData(card1Data.volumeData);
        setOrOccupancy(card1Data.orOccupancy);
        setCurrentPeriodSurgeries(card1Data.surgeries);
    }, [card1Data]);

    useEffect(() => {
        setSuspensionReasons(card2Data);
    }, [card2Data]);

    useEffect(() => {
        setReferralData(card3Data.referrals);
        setReferringDoctorsList(card3Data.uniqueReferrers);
    }, [card3Data]);

    useEffect(() => {
        setEfficiencyData(card4Data);
    }, [card4Data]);

    useEffect(() => {
        setPredictiveStats(card5Data);
    }, [card5Data]);

    useEffect(() => {
        setProcedureCasuistry(card6Data);
    }, [card6Data]);

    // Calculate Referral Stats when selection changes
    useEffect(() => {
        const referrals = card3Data.referrals;
        if (!referrals || referrals.length === 0) {
            setTargetSurgeonStats([]);
            return;
        }

        const statsByGroup: Record<string, { displayName: string; surgeries: any[] }> = {};
        let totalCount = 0;

        if (selectedReferrerId) {
            const myReferrals = referrals.filter(s => s.referring_doctor_id === selectedReferrerId);
            totalCount = myReferrals.length;
            myReferrals.forEach((s: any) => {
                const rawName = s.doctors?.full_name || 'Sin Asignar';
                const key = rawName.trim().replace(/\s+/g, ' ').toUpperCase();
                if (!statsByGroup[key]) {
                    statsByGroup[key] = { displayName: rawName.trim().replace(/\s+/g, ' '), surgeries: [] };
                }
                statsByGroup[key].surgeries.push(s);
            });
        } else {
            totalCount = referrals.length;
            referrals.forEach((s: any) => {
                const rawName = referralSummaryMode === 'Referring'
                    ? s.referring_doctor?.full_name || 'Desconocido'
                    : s.doctors?.full_name || 'Sin Asignar';
                const key = rawName.trim().replace(/\s+/g, ' ').toUpperCase();
                if (!statsByGroup[key]) {
                    statsByGroup[key] = { displayName: rawName.trim().replace(/\s+/g, ' '), surgeries: [] };
                }
                statsByGroup[key].surgeries.push(s);
            });
        }

        const processed = Object.values(statsByGroup).map(group => ({
            name: group.displayName,
            count: group.surgeries.length,
            percentage: totalCount > 0 ? Math.round((group.surgeries.length / totalCount) * 100) : 0,
            surgeries: group.surgeries
        })).sort((a, b) => b.count - a.count);

        setTargetSurgeonStats(processed);
    }, [card3Data.referrals, selectedReferrerId, referralSummaryMode]);

    const activeReferrer = selectedReferrerId; // Helper for closure if needed


    // --- Previous period calculation & KPI Variations ---
    const { startDate: currentPeriodStart, endDate: currentPeriodEnd } = useMemo(() => {
        return getPeriodDates(period, referenceDate, globalCustomRange);
    }, [period, referenceDate, globalCustomRange]);

    const { prevStartDate, prevEndDate } = useMemo(() => {
        return getPreviousPeriodDates(period, currentPeriodStart, currentPeriodEnd);
    }, [period, currentPeriodStart, currentPeriodEnd]);

    const prevMetrics = useMemo(() => {
        return calculateDashboardMetrics(enrichedSurgeries, rawOrs, holidays, prevStartDate, prevEndDate);
    }, [enrichedSurgeries, rawOrs, holidays, prevStartDate, prevEndDate]);

    const comparisonLabel = useMemo(() => {
        return formatComparisonRange(prevStartDate, prevEndDate);
    }, [prevStartDate, prevEndDate]);

    const kpis = useMemo(() => {
        const activeStats = globalStats;

        // 1. Cirugías Realizadas (variación relativa %)
        const currCompleted = activeStats.totalCompleted;
        const prevCompleted = prevMetrics.totalCompleted;
        let completedTrend = 'Sin datos del período anterior';
        let completedHasTrend = false;
        let completedIsPositive = true;

        if (prevMetrics.hasData && prevMetrics.totalPeriod > 0) {
            completedHasTrend = true;
            if (prevCompleted === 0) {
                const diff = currCompleted > 0 ? 100 : 0;
                completedTrend = (diff >= 0 ? '+' : '') + `${diff}%`;
                completedIsPositive = diff >= 0;
            } else {
                const diffRel = ((currCompleted - prevCompleted) / prevCompleted) * 100;
                completedTrend = (diffRel >= 0 ? '+' : '') + `${Math.round(diffRel)}%`;
                completedIsPositive = diffRel >= 0;
            }
        }

        // 2. Puntualidad Primer Turno (diferencia en pp)
        const currPunctRate = activeStats.punctualityRate;
        const prevPunctRate = prevMetrics.punctualityRate;
        let punctTrend = 'Sin datos del período anterior';
        let punctHasTrend = false;
        let punctIsPositive = true;

        if (prevMetrics.hasData && prevMetrics.punctualityCount > 0) {
            punctHasTrend = true;
            const diffPp = currPunctRate - prevPunctRate;
            punctTrend = (diffPp >= 0 ? '+' : '') + `${diffPp.toFixed(1).replace('.', ',')} pp`;
            punctIsPositive = diffPp >= 0;
        }

        // 3. Tasa de Suspensión (diferencia en pp; baja = verde)
        const currSuspRate = activeStats.suspensionRate;
        const prevSuspRate = prevMetrics.suspensionRate;
        let suspTrend = 'Sin datos del período anterior';
        let suspHasTrend = false;
        let suspIsPositive = true;

        if (prevMetrics.hasData && prevMetrics.totalPeriod > 0) {
            suspHasTrend = true;
            const diffPp = currSuspRate - prevSuspRate;
            suspTrend = (diffPp >= 0 ? '+' : '') + `${diffPp.toFixed(1).replace('.', ',')} pp`;
            suspIsPositive = diffPp <= 0; // Suspensión que baja = verde
        }

        // 4. Ocupación Quirófano (diferencia en pp; sube = verde)
        const currOccRate = activeStats.avgOccupancy;
        const prevOccRate = prevMetrics.avgOccupancy;
        let occTrend = 'Sin datos del período anterior';
        let occHasTrend = false;
        let occIsPositive = true;

        if (prevMetrics.hasData && prevMetrics.orOccupancyData.some((o: any) => o.usefulMinutes > 0)) {
            occHasTrend = true;
            const diffPp = currOccRate - prevOccRate;
            occTrend = (diffPp >= 0 ? '+' : '') + `${diffPp.toFixed(1).replace('.', ',')} pp`;
            occIsPositive = diffPp >= 0;
        }

        return [
            {
                title: 'Cirugías Realizadas',
                value: activeStats.totalCompleted,
                trend: completedTrend,
                hasTrend: completedHasTrend,
                isPositive: completedIsPositive,
                comparisonPeriod: comparisonLabel,
                icon: 'medical_services',
                color: 'blue',
                tooltip: 'Cirugías con estado completado, horario real de finalización cargado o con alta médica de internación registrada (±2 días).',
                onClick: () => {
                    setVolumeModalFilter('completed');
                    setVolumeModalOpen(true);
                }
            },
            {
                title: 'Puntualidad Primer Turno',
                value: activeStats.punctualityRateStr,
                subtext: `Demora promedio: ${activeStats.punctualityAvgDelay} min (${activeStats.punctualityCount} cirugías)`,
                trend: punctTrend,
                hasTrend: punctHasTrend,
                isPositive: punctIsPositive,
                comparisonPeriod: comparisonLabel,
                icon: 'schedule',
                color: 'emerald',
                tooltip: 'Porcentaje de primeras cirugías programadas del día por quirófano (lunes a viernes hábiles, no guardia) iniciadas con demora ≤ 15 min.',
                onClick: () => {
                    setPunctualityModalOpen(true);
                }
            },
            {
                title: 'Tasa de Suspensión',
                value: activeStats.suspensionRateStr,
                trend: suspTrend,
                hasTrend: suspHasTrend,
                isPositive: suspIsPositive,
                comparisonPeriod: comparisonLabel,
                icon: 'cancel',
                color: 'red',
                tooltip: '(Cirugías suspendidas / Total de cirugías programadas en el período) × 100. Las canceladas están excluidas.'
            },
            {
                title: 'Ocupación Quirófano',
                value: activeStats.avgOccupancyStr,
                trend: occTrend,
                hasTrend: occHasTrend,
                isPositive: occIsPositive,
                comparisonPeriod: comparisonLabel,
                icon: 'door_sliding',
                color: 'purple',
                tooltip: '(Minutos de cirugías realizadas / Minutos útiles) en días hábiles (lunes a viernes de 06:30 a 20:00, 810 min/día por quirófano), excluyendo feriados nacionales y cirugías de guardia.'
            }
        ];
    }, [globalStats, prevMetrics, comparisonLabel]);

    // Simple CSS Chart Components
    const BarChartItem = ({ label, height, colorClass, isCurrent, subLabel }: any) => (
        <div className="flex flex-col items-center gap-2 flex-1 group min-w-[40px]">
            <div className={`relative w-full bg-slate-100 rounded-t-lg h-32 flex items-end justify-center overflow-hidden transition-all ${isCurrent ? 'ring-2 ring-slate-900 border-x-2 border-t-2 border-slate-900 shadow-[0_-4px_10px_rgba(0,0,0,0.1)]' : ''}`}>
                <div className={`w-full mx-1 rounded-t-md transition-all group-hover:opacity-80 ${colorClass}`} style={{ height: height }}></div>
                {isCurrent && (
                    <div className="absolute top-1 left-1/2 -translate-x-1/2 bg-slate-900 text-white text-[8px] font-bold px-1 rounded-sm uppercase tracking-tighter">
                        Hoy
                    </div>
                )}
            </div>
            <div className="flex flex-col items-center">
                <span className={`text-[10px] ${isCurrent ? 'text-slate-900 font-bold' : 'text-slate-500 font-medium'}`}>{label}</span>
                {subLabel && <span className="text-[8px] text-slate-400 font-bold">{subLabel}</span>}
            </div>
        </div>
    );

    return (
        <div className="flex-1 h-full overflow-y-auto bg-slate-50 p-8 font-sans">
            <ProgressBar isLoading={loading} />
            <div className="max-w-[1600px] mx-auto flex flex-col gap-8">

                {/* Header */}
                <div className="flex flex-col md:flex-row justify-between items-start md:items-end gap-4">
                    <div>
                        <div className="flex items-center gap-2 mb-1">
                            <span className="bg-slate-900 text-white text-[10px] font-bold px-2 py-0.5 rounded uppercase tracking-wider">Dirección</span>
                            <span className="text-slate-400 text-xs font-medium">Acceso Ejecutivo</span>
                        </div>
                        <h1 className="text-2xl font-bold text-slate-900">
                            {activeTab === 'surgeries' ? 'Resultados Quirúrgicos' : 'Estadísticas de Internación y Enfermería'}
                        </h1>
                        <p className="text-slate-500 text-sm">
                            {activeTab === 'surgeries' 
                                ? 'Análisis de rendimiento, eficiencia y calidad de atención.' 
                                : 'Estadísticas de ocupación de camas, tiempos de limpieza y flujo de internación.'}
                        </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 bg-slate-100/50 p-1.5 rounded-2xl border border-slate-200 backdrop-blur-sm">
                        {/* Selector de Sección */}
                        <div className="flex bg-slate-200/60 p-0.5 rounded-xl border border-slate-300/30 mr-2">
                            <button
                                onClick={() => setActiveTab('surgeries')}
                                className={`px-4 py-1.5 rounded-lg text-xs font-black transition-all ${
                                    activeTab === 'surgeries'
                                        ? 'bg-white text-slate-900 shadow-sm'
                                        : 'text-slate-500 hover:text-slate-900'
                                }`}
                            >
                                Área Quirúrgica
                            </button>
                            <button
                                onClick={() => setActiveTab('nursing')}
                                className={`px-4 py-1.5 rounded-lg text-xs font-black transition-all ${
                                    activeTab === 'nursing'
                                        ? 'bg-white text-slate-900 shadow-sm'
                                        : 'text-slate-500 hover:text-slate-900'
                                }`}
                            >
                                Internación / Enfermería
                            </button>
                        </div>

                        {activeTab === 'surgeries' && (
                            <>
                                {['Esta Semana', 'Este Mes', 'Este Trimestre', 'Este Año', 'Personalizado'].map((p) => (
                                    <button
                                        key={p}
                                        onClick={() => {
                                            setPeriod(p);
                                            setReferenceDate(new Date());
                                        }}
                                        className={`px-5 py-2.5 rounded-xl text-sm font-bold transition-all duration-300 active:scale-95 ${period === p
                                            ? 'bg-slate-900 text-white shadow-xl shadow-slate-900/20 translate-y-[-1px]'
                                            : 'text-slate-500 hover:text-slate-900 hover:bg-white/80 hover:shadow-sm'
                                            }`}
                                    >
                                        {p}
                                    </button>
                                ))}

                                <div className="w-[1px] h-6 bg-slate-300 mx-1 hidden md:block" />

                                {(period !== 'Este Mes' || !isSameMonth(referenceDate, new Date())) && (
                                    <button
                                        onClick={handleBackToToday}
                                        className="px-5 py-2.5 rounded-xl bg-indigo-50 text-indigo-700 hover:bg-indigo-100 hover:text-indigo-800 transition-all duration-300 flex items-center gap-2 border border-indigo-200 active:scale-95 shadow-sm font-bold"
                                        title="Volver a Hoy"
                                    >
                                        <Calendar className="w-4 h-4" />
                                        <span className="text-xs">Volver a Hoy</span>
                                    </button>
                                )}
                            </>
                        )}
                    </div>
                </div>

                {activeTab === 'nursing' ? (
                    <HospitalizationStats />
                ) : (
                    <>
                        {period === 'Personalizado' && (
                    <div className="flex flex-wrap items-center gap-6 p-5 bg-white rounded-2xl border border-slate-200 shadow-xl shadow-slate-200/20 animate-in slide-in-from-top duration-500 ease-out">
                        <div className="flex items-center gap-3 group">
                            <span className="text-xs font-black text-slate-400 uppercase tracking-widest">Desde</span>
                            <div className="relative">
                                <input
                                    type="date"
                                    value={globalCustomRange.start}
                                    onChange={(e) => setGlobalCustomRange(prev => ({ ...prev, start: e.target.value }))}
                                    className="bg-slate-50 border border-slate-200 rounded-xl px-4 py-2 text-sm text-slate-900 focus:ring-4 focus:ring-slate-900/5 focus:border-slate-900 outline-none transition-all font-bold appearance-none cursor-pointer"
                                />
                                <Calendar className="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none group-focus-within:text-slate-900" />
                            </div>
                        </div>
                        <div className="w-8 h-[2px] bg-slate-200 rounded-full" />
                        <div className="flex items-center gap-3 group">
                            <span className="text-xs font-black text-slate-400 uppercase tracking-widest">Hasta</span>
                            <div className="relative">
                                <input
                                    type="date"
                                    value={globalCustomRange.end}
                                    onChange={(e) => setGlobalCustomRange(prev => ({ ...prev, end: e.target.value }))}
                                    className="bg-slate-50 border border-slate-200 rounded-xl px-4 py-2 text-sm text-slate-900 focus:ring-4 focus:ring-slate-900/5 focus:border-slate-900 outline-none transition-all font-bold appearance-none cursor-pointer"
                                />
                                <Calendar className="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none group-focus-within:text-slate-900" />
                            </div>
                        </div>
                        <div className="lg:ml-auto flex items-center gap-2 text-slate-400">
                            <Filter className="w-4 h-4" />
                            <span className="text-[10px] font-bold uppercase tracking-wider">Filtro Global Activo</span>
                        </div>
                    </div>
                )}

                {/* KPI Grid */}
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                    {kpis.map((kpi, idx) => {
                        const isClickable = typeof kpi.onClick === 'function';
                        const colorClasses = KPI_COLOR_MAP[kpi.color] || { bg: 'bg-slate-50', text: 'text-slate-600' };
                        return (
                            <div 
                                key={idx} 
                                onClick={kpi.onClick}
                                className={`bg-white p-6 rounded-xl border border-slate-200 shadow-sm flex items-start justify-between relative group ${
                                    isClickable ? 'cursor-pointer hover:border-indigo-400 hover:shadow-md transition-all active:scale-[0.99]' : ''
                                }`}
                                title={isClickable ? 'Hacer clic para ver el detalle de cirugías' : undefined}
                            >
                                <div className="flex-1 pr-2">
                                    <div className="flex items-center gap-1.5 mb-1">
                                        <p className="text-slate-500 text-xs font-bold uppercase tracking-wider">{kpi.title}</p>
                                        {isClickable && (
                                            <span className="material-symbols-outlined text-[13px] text-slate-400 group-hover:text-indigo-600 transition-colors">open_in_new</span>
                                        )}
                                        {kpi.tooltip && (
                                            <div className="relative group/tooltip inline-flex items-center">
                                                <span className="material-symbols-outlined text-[14px] text-slate-300 hover:text-slate-500 cursor-help transition-colors">info</span>
                                                <div className="absolute left-1/2 -translate-x-1/2 bottom-full mb-2 hidden group-hover/tooltip:block w-64 p-2 bg-slate-900 text-white text-[11px] font-medium rounded-lg shadow-xl z-30 pointer-events-none leading-snug text-center">
                                                    {kpi.tooltip}
                                                    <div className="absolute top-full left-1/2 -translate-x-1/2 border-4 border-transparent border-t-slate-900"></div>
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                    <h3 className="text-3xl font-black text-slate-900">{kpi.value}</h3>
                                    {kpi.subtext && (
                                        <p className="text-[11px] text-slate-400 font-semibold mt-0.5">{kpi.subtext}</p>
                                    )}
                                    <div className="mt-2 flex flex-col gap-0.5">
                                        {kpi.hasTrend ? (
                                            <div className={`flex items-center gap-1 text-xs font-bold ${kpi.isPositive ? 'text-emerald-600' : 'text-red-600'}`}>
                                                <span className="material-symbols-outlined text-sm">
                                                    {kpi.isPositive ? 'trending_up' : 'trending_down'}
                                                </span>
                                                <span>{kpi.trend} vs período anterior</span>
                                            </div>
                                        ) : (
                                            <div className="flex items-center gap-1 text-xs font-medium text-slate-400">
                                                <span>Sin datos del período anterior</span>
                                            </div>
                                        )}
                                        {kpi.comparisonPeriod && (
                                            <span className="text-[10px] text-slate-400 font-medium">
                                                vs {kpi.comparisonPeriod}
                                            </span>
                                        )}
                                    </div>
                                </div>
                                <div className={`p-3 rounded-lg ${colorClasses.bg} ${colorClasses.text} shrink-0`}>
                                    <span className="material-symbols-outlined text-2xl">{kpi.icon}</span>
                                </div>
                            </div>
                        );
                    })}
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">

                    {/* Chart: Activity Volume */}
                    <div className="lg:col-span-2 bg-white p-6 rounded-xl border border-slate-200 shadow-sm">
                        <div className="flex justify-between items-center mb-6">
                            <div>
                                <h3 className="font-bold text-slate-900">Volumen Quirúrgico</h3>
                                <p className="text-[10px] text-slate-400 font-bold uppercase tracking-wider">
                                    {chartMode === 'Volume' ? 'Cirugías por periodo' : 'Ocupación por quirófano'}
                                </p>
                                {renderCardFilterControls(isLocalVolumen, setIsLocalVolumen, periodVolumen, setPeriodVolumen, customRangeVolumen, setCustomRangeVolumen)}
                            </div>
                            <div className="bg-slate-100 p-1 rounded-lg flex gap-1">
                                <button
                                    onClick={() => setChartMode('Volume')}
                                    className={`px-3 py-1 rounded text-[10px] font-bold transition-all ${chartMode === 'Volume' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-400 hover:text-slate-600'}`}
                                >
                                    Temporal
                                </button>
                                <button
                                    onClick={() => setChartMode('Occupancy')}
                                    className={`px-3 py-1 rounded text-[10px] font-bold transition-all ${chartMode === 'Occupancy' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-400 hover:text-slate-600'}`}
                                >
                                    Quirófanos
                                </button>
                            </div>
                        </div>

                        {/* Dynamic Chart */}
                        <div className="h-64 w-full flex items-end gap-3 px-2 border-b border-slate-100 pb-4 overflow-x-auto scrollbar-hide">
                            {chartMode === 'Occupancy' ? (
                                orOccupancy.map((or, idx) => (
                                    <BarChartItem
                                        key={idx}
                                        label={or.name}
                                        height={`${or.value}%`}
                                        colorClass={or.value > 90 ? "bg-emerald-500" : or.value > 50 ? "bg-blue-400" : "bg-amber-400"}
                                    />
                                ))
                            ) : (
                                <ResponsiveContainer width="100%" height="100%" minHeight={100}>
                                    <BarChart data={volumeData} onClick={(data: any) => {
                                        if (data && data.activePayload && data.activePayload.length > 0) {
                                            handleChartClick(data.activePayload[0].payload);
                                        }
                                    }}>
                                        <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" vertical={false} />
                                        <XAxis
                                            dataKey="label"
                                            stroke="#94a3b8"
                                            fontSize={10}
                                            tickLine={false}
                                            axisLine={false}
                                        />
                                        <YAxis stroke="#94a3b8" fontSize={10} tickLine={false} axisLine={false} />
                                        <Tooltip
                                            cursor={{ fill: '#f8fafc' }}
                                            contentStyle={{
                                                backgroundColor: '#ffffff',
                                                border: '1px solid #e2e8f0',
                                                borderRadius: '8px',
                                                fontSize: '12px',
                                                boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)'
                                            }}
                                        />
                                        <Bar
                                            dataKey="value"
                                            radius={[4, 4, 0, 0]}
                                            className="cursor-pointer"
                                        >
                                            {volumeData.map((entry, index) => (
                                                <Cell
                                                    key={`cell-${index}`}
                                                    fill={entry.isCurrent ? '#0f172a' : '#cbd5e1'}
                                                    className="hover:fill-slate-700 transition-colors duration-200"
                                                />
                                            ))}
                                        </Bar>
                                    </BarChart>
                                </ResponsiveContainer>
                            )}
                            {(chartMode === 'Occupancy' ? orOccupancy.length === 0 : volumeData.length === 0) && (
                                <div className="w-full h-full flex items-center justify-center text-slate-300 italic">No hay datos disponibles.</div>
                            )}
                        </div>

                        {/* Calculation Legend */}
                        <div className="px-4 py-2 bg-slate-50 border-x border-slate-100 flex flex-col gap-1">
                            <div className="flex items-center gap-2">
                                <span className="material-symbols-outlined text-slate-400 text-sm">info</span>
                                <p className="text-[9px] text-slate-500 leading-tight">
                                    <span className="font-bold">Cálculo de Ocupación:</span> (Minutos de cirugías realizadas / Minutos útiles).
                                    El tiempo útil considera Lunes a Viernes de 06:30 a 20:00 (810 min/día por quirófano), excluyendo feriados nacionales y cirugías de guardia.
                                </p>
                            </div>
                            {missingHolidayYears.length > 0 && (
                                <p className="text-[9px] text-amber-700 bg-amber-50 px-2 py-0.5 rounded border border-amber-200 inline-block font-medium">
                                    ⚠️ Ocupación calculada sin feriados de {missingHolidayYears.join(', ')}
                                </p>
                            )}
                        </div>

                        {(() => {
                            const activeStats = card1Data?.stats || stats;
                            const diffCount = Math.max(0, Number(activeStats.totalPeriod) - Number(activeStats.totalCompleted));
                            const effectiveCount = activeStats.effectiveExpected ?? (Number(activeStats.totalPeriod) - (activeStats.suspendedCount || 0) - (activeStats.cancelledCount || 0));
                            return (
                                <div className="mt-4 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-3 text-center border-t border-slate-100 pt-4">
                                    <div className="p-2">
                                        <p className="text-[10px] text-slate-400 uppercase font-bold tracking-tight">Ocupación Promedio</p>
                                        <p className="font-black text-slate-900 text-lg">{activeStats.avgOccupancy}</p>
                                    </div>
                                    <div 
                                        onClick={() => {
                                            setVolumeModalFilter('completed');
                                            setVolumeModalOpen(true);
                                        }}
                                        className="p-2 rounded-xl hover:bg-emerald-50 border border-transparent hover:border-emerald-200 cursor-pointer transition-all group active:scale-95 flex flex-col items-center justify-center"
                                        title="Hacer clic para ver las cirugías realizadas contempladas"
                                    >
                                        <p className="text-[10px] text-slate-400 group-hover:text-emerald-700 uppercase font-bold tracking-tight flex items-center justify-center gap-1">
                                            Cirugías Realizadas
                                            <span className="material-symbols-outlined text-[13px] opacity-0 group-hover:opacity-100 transition-opacity">open_in_new</span>
                                        </p>
                                        <p className="font-black text-emerald-600 text-lg">{activeStats.totalCompleted}</p>
                                        <span className="text-[9px] text-emerald-600 font-bold opacity-0 group-hover:opacity-100 transition-opacity leading-none mt-0.5">Ver listado</span>
                                    </div>
                                    <div 
                                        onClick={() => {
                                            setVolumeModalFilter('all');
                                            setVolumeModalOpen(true);
                                        }}
                                        className="p-2 rounded-xl hover:bg-indigo-50 border border-transparent hover:border-indigo-200 cursor-pointer transition-all group active:scale-95 flex flex-col items-center justify-center"
                                        title="Hacer clic para ver todas las cirugías programadas contempladas"
                                    >
                                        <p className="text-[10px] text-slate-400 group-hover:text-indigo-700 uppercase font-bold tracking-tight flex items-center justify-center gap-1">
                                            Cirugías Programadas
                                            <span className="material-symbols-outlined text-[13px] opacity-0 group-hover:opacity-100 transition-opacity">open_in_new</span>
                                        </p>
                                        <p className="font-black text-indigo-600 text-lg">{activeStats.totalPeriod}</p>
                                        {diffCount > 0 ? (
                                            <button
                                                type="button"
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    setVolumeModalFilter('difference');
                                                    setVolumeModalOpen(true);
                                                }}
                                                className="inline-flex items-center gap-1 text-[9px] font-black text-amber-700 bg-amber-100/90 hover:bg-amber-200 border border-amber-300 px-2 py-0.5 rounded-full cursor-pointer transition-all mt-1 shadow-xs active:scale-95"
                                                title="Hacer clic para ver las cirugías que marcan la diferencia (pendientes o suspendidas)"
                                            >
                                                <AlertCircle className="w-2.5 h-2.5 text-amber-600" />
                                                Δ {diffCount} sin completar
                                            </button>
                                        ) : (
                                            <span className="text-[9px] text-indigo-600 font-bold opacity-0 group-hover:opacity-100 transition-opacity leading-none mt-0.5">Ver listado</span>
                                        )}
                                    </div>
                                    <div 
                                        onClick={() => {
                                            setVolumeModalFilter('effective');
                                            setVolumeModalOpen(true);
                                        }}
                                        className="p-2 rounded-xl hover:bg-sky-50 border border-transparent hover:border-sky-200 cursor-pointer transition-all group active:scale-95 flex flex-col items-center justify-center"
                                        title="Hacer clic para ver las cirugías efectivas esperadas (realizadas + programadas activas de hoy en adelante, sin suspendidas ni vencidas)"
                                    >
                                        <p className="text-[10px] text-slate-400 group-hover:text-sky-700 uppercase font-bold tracking-tight flex items-center justify-center gap-1">
                                            Efectivas Esperadas
                                            <span className="material-symbols-outlined text-[13px] opacity-0 group-hover:opacity-100 transition-opacity">open_in_new</span>
                                        </p>
                                        <p className="font-black text-sky-600 text-lg">{effectiveCount}</p>
                                        <span className="text-[9px] text-sky-600 font-bold opacity-0 group-hover:opacity-100 transition-opacity leading-none mt-0.5 whitespace-nowrap">
                                            {activeStats.totalCompleted} real + {activeStats.activeScheduledCount || 0} agenda
                                        </span>
                                    </div>
                                    <div className="p-2">
                                        <p className="text-[10px] text-slate-400 uppercase font-bold tracking-tight">Quirófanos Activos</p>
                                        <p className="font-black text-slate-900 text-lg">{orOccupancy.length}</p>
                                    </div>
                                </div>
                            );
                        })()}
                    </div>

                    {/* Chart: Suspension Reasons */}
                    <div className="bg-white p-6 rounded-xl border border-slate-200 shadow-sm flex flex-col">
                        <h3 className="font-bold text-slate-900">Motivos de Suspensión</h3>
                        {renderCardFilterControls(isLocalSuspensiones, setIsLocalSuspensiones, periodSuspensiones, setPeriodSuspensiones, customRangeSuspensiones, setCustomRangeSuspensiones)}
                        <div className="flex-1 flex flex-col justify-center gap-6 mt-4">
                            {suspensionReasons.map((reason, suspensionIndex) => (
                                <div key={suspensionIndex}>
                                    <div className="flex justify-between text-xs mb-1 font-medium">
                                        <span className="text-slate-700">{reason.label}</span>
                                        <span className="text-slate-900 font-bold">{reason.value}% ({reason.count})</span>
                                    </div>
                                    <div className="w-full bg-slate-100 rounded-full h-2">
                                        <div className={`h-2 rounded-full ${reason.color}`} style={{ width: `${reason.value}%` }}></div>
                                    </div>
                                </div>
                            ))}
                            {suspensionReasons.length === 0 && (
                                <div className="text-center text-slate-400 text-sm">No hay suspensiones registradas.</div>
                            )}
                        </div>
                        <div className="mt-6 p-4 bg-red-50 rounded-lg border border-red-100">
                            <p className="text-xs text-red-800 font-medium flex items-start gap-2">
                                <span className="material-symbols-outlined text-sm">warning</span>
                                Analice los motivos de suspensión para tomar acciones correctivas inmediatas.
                            </p>
                        </div>
                    </div>
                </div>

                {/* --- Referral Analysis Section --- */}
                <div className="bg-white p-6 rounded-xl border border-slate-200 shadow-sm">
                    <div className="flex flex-col md:flex-row justify-between items-start md:items-center mb-6 gap-4">
                        <div>
                            <h3 className="font-bold text-slate-900 leading-tight">Análisis de Derivaciones</h3>
                            <p className="text-xs text-slate-500 mb-3">Distribución de pacientes derivados por médico.</p>

                            {!selectedReferrerId && (
                                <div className="flex bg-slate-100/80 p-1 rounded-xl w-fit border border-slate-200/50 backdrop-blur-sm">
                                    <button
                                        onClick={() => setReferralSummaryMode('Referring')}
                                        className={`px-4 py-1.5 rounded-lg text-[10px] font-black uppercase tracking-wider transition-all duration-300 ${referralSummaryMode === 'Referring' ? 'bg-white text-indigo-600 shadow-sm ring-1 ring-slate-200/50' : 'text-slate-400 hover:text-slate-600'}`}
                                    >
                                        Médicos Derivantes
                                    </button>
                                    <button
                                        onClick={() => setReferralSummaryMode('Receiving')}
                                        className={`px-4 py-1.5 rounded-lg text-[10px] font-black uppercase tracking-wider transition-all duration-300 ${referralSummaryMode === 'Receiving' ? 'bg-white text-indigo-600 shadow-sm ring-1 ring-slate-200/50' : 'text-slate-400 hover:text-slate-600'}`}
                                    >
                                        Cirujanos Receptores
                                    </button>
                                </div>
                            )}
                        </div>
                        <div className="relative min-w-[250px]">
                            <div className="flex flex-col gap-4">
                                <div className="flex items-center justify-between p-4 bg-white rounded-2xl border border-slate-200 shadow-sm">
                                    <div className="flex items-center gap-3">
                                        <div className={`w-10 h-10 rounded-xl flex items-center justify-center transition-colors ${isReferralFilterIndependent ? 'bg-indigo-50 text-indigo-600' : 'bg-slate-50 text-slate-400'}`}>
                                            <Calendar className="w-5 h-5" />
                                        </div>
                                        <div>
                                            <p className="text-sm font-bold text-slate-900">Filtro independiente</p>
                                            <p className="text-[10px] text-slate-400 font-bold uppercase tracking-wider">Ignorar filtro general</p>
                                        </div>
                                    </div>
                                    <label className="relative inline-flex items-center cursor-pointer">
                                        <input
                                            type="checkbox"
                                            className="sr-only peer"
                                            checked={isReferralFilterIndependent}
                                            onChange={(e) => setIsReferralFilterIndependent(e.target.checked)}
                                        />
                                        <div className="w-11 h-6 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full rtl:peer-checked:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-indigo-600"></div>
                                    </label>
                                </div>

                                {isReferralFilterIndependent && (
                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4 p-4 bg-white rounded-2xl border border-slate-200 shadow-lg shadow-slate-200/20 animate-in fade-in slide-in-from-top-2 duration-300">
                                        <div className="md:col-span-2 space-y-1.5">
                                            <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest ml-1">Periodo</label>
                                            <select
                                                value={periodDerivaciones}
                                                onChange={(e) => setPeriodDerivaciones(e.target.value)}
                                                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-4 py-2 text-sm text-slate-900 font-bold outline-none focus:ring-4 focus:ring-indigo-500/5 focus:border-indigo-500 transition-all"
                                            >
                                                {['Esta Semana', 'Este Mes', 'Este Trimestre', 'Este Año', 'Personalizado'].map(p => (
                                                    <option key={p} value={p}>{p}</option>
                                                ))}
                                            </select>
                                        </div>
                                        {periodDerivaciones === 'Personalizado' && (
                                            <>
                                                <div className="space-y-1.5">
                                            <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest ml-1">Fecha Inicio</label>
                                            <input
                                                type="date"
                                                value={referralDateRange.start}
                                                onChange={(e) => setReferralDateRange(prev => ({ ...prev, start: e.target.value }))}
                                                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-4 py-2 text-sm text-slate-900 outline-none focus:ring-4 focus:ring-indigo-500/5 focus:border-indigo-500 font-bold transition-all"
                                            />
                                        </div>
                                        <div className="space-y-1.5">
                                            <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest ml-1">Fecha Fin</label>
                                            <input
                                                type="date"
                                                value={referralDateRange.end}
                                                onChange={(e) => setReferralDateRange(prev => ({ ...prev, end: e.target.value }))}
                                                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-4 py-2 text-sm text-slate-900 outline-none focus:ring-4 focus:ring-indigo-500/5 focus:border-indigo-500 font-bold transition-all"
                                            />
                                        </div>
                                            </>
                                        )}
                                        <button
                                            onClick={() => {
                                                setPeriodDerivaciones('Personalizado');
                                                setReferralDateRange({ start: '2020-01-01', end: format(new Date(), 'yyyy-MM-dd') });
                                            }}
                                            className="md:col-span-2 py-2.5 text-[10px] font-black uppercase tracking-widest text-indigo-600 hover:text-indigo-700 hover:bg-indigo-50 rounded-xl transition-all border border-indigo-100 active:scale-[0.98]"
                                        >
                                            Ver Histórico Completo
                                        </button>
                                    </div>
                                )}

                                <select
                                    value={selectedReferrerId}
                                    onChange={(e) => setSelectedReferrerId(e.target.value)}
                                    className="w-full bg-white border border-slate-200 rounded-xl px-4 py-3.5 text-slate-900 text-sm font-bold focus:ring-4 focus:ring-slate-900/5 focus:border-slate-900 outline-none appearance-none transition-all shadow-sm"
                                >
                                    <option value="">Seleccione médico derivante...</option>
                                    {referringDoctorsList.map(doc => (
                                        <option key={doc.id} value={doc.id}>{doc.name}</option>
                                    ))}
                                </select>
                            </div>
                            <span className="material-symbols-outlined absolute right-3 top-2.5 text-slate-500 pointer-events-none">arrow_drop_down</span>
                        </div>
                    </div>

                    {referralData.length > 0 ? (
                        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
                            {/* Chart Area */}
                            <div className="lg:col-span-2">
                                <h4 className="text-sm font-bold text-slate-700 mb-6 flex items-center gap-2">
                                    <span className={`w-1.5 h-1.5 rounded-full bg-indigo-500 animate-pulse`}></span>
                                    {selectedReferrerId
                                        ? 'Destino de Referencias'
                                        : referralSummaryMode === 'Referring'
                                            ? 'Ranking de Médicos Derivantes (Origen)'
                                            : 'Ranking de Cirujanos Receptores (Destino)'}
                                </h4>
                                <div className="space-y-4">
                                    {targetSurgeonStats.map((stat, idx) => (
                                        <div
                                            key={idx}
                                            className="group cursor-pointer"
                                            onClick={() => setSelectedReferralGroup({ title: stat.name, surgeries: stat.surgeries })}
                                        >
                                            <div className="flex justify-between text-xs mb-1 font-semibold">
                                                <span className="text-slate-700 group-hover:text-indigo-600 transition-colors uppercase tracking-tight">{stat.name}</span>
                                                <span className="text-slate-900 group-hover:scale-110 transition-transform origin-right">{stat.count} Pacientes ({stat.percentage}%)</span>
                                            </div>
                                            <div className="w-full bg-slate-50 rounded-lg h-8 relative overflow-hidden border border-slate-100 group-hover:border-indigo-200 transition-colors">
                                                <div
                                                    className="h-full bg-indigo-600 rounded-lg transition-all duration-500 ease-out group-hover:bg-indigo-500 relative min-w-[2px] shadow-[0_0_10px_rgba(79,70,229,0.3)]"
                                                    style={{ width: `${stat.percentage}%` }}
                                                >
                                                    {stat.percentage > 10 && (
                                                        <span className="absolute right-2 top-1/2 -translate-y-1/2 text-[10px] font-bold text-white tracking-wider">
                                                            {stat.percentage}%
                                                        </span>
                                                    )}
                                                </div>
                                            </div>
                                        </div>
                                    ))}
                                    {targetSurgeonStats.length === 0 && (
                                        <div className="p-8 text-center text-slate-400 italic bg-slate-50 rounded-lg border border-slate-100 border-dashed">
                                            No hay registros disponibles para el criterio seleccionado.
                                        </div>
                                    )}
                                </div>
                            </div>

                            {/* Summary Box */}
                            <div className="bg-white rounded-2xl p-8 flex flex-col justify-center border border-slate-200 shadow-xl shadow-slate-200/20">
                                <div className="text-center mb-8">
                                    <div className="w-16 h-16 bg-indigo-50 rounded-2xl flex items-center justify-center mx-auto mb-4">
                                        <Users className="w-8 h-8 text-indigo-600" />
                                    </div>
                                    <p className="text-[10px] text-slate-400 font-black uppercase tracking-[0.2em] mb-1">Total Derivaciones</p>
                                    <p className="text-5xl font-black text-slate-900">
                                        {targetSurgeonStats.reduce((acc, curr) => acc + curr.count, 0)}
                                    </p>
                                    <p className="text-[10px] text-slate-500 font-bold mt-2 bg-slate-100 py-1 px-3 rounded-full inline-block">
                                        {selectedReferrerId ? 'Dr. Seleccionado' : 'Todos los médicos'}
                                    </p>
                                </div>
                                <div className="space-y-4">
                                    <div className="flex items-start gap-3 bg-slate-50 p-4 rounded-xl border border-slate-100">
                                        <CheckCircle2 className="w-5 h-5 text-emerald-500 shrink-0" />
                                        <p className="text-xs text-slate-600 leading-relaxed font-medium">
                                            {selectedReferrerId
                                                ? `Se derivó a ${targetSurgeonStats.length} cirujanos distintos.`
                                                : `Participación de ${targetSurgeonStats.length} médicos derivantes.`}
                                        </p>
                                    </div>
                                    <div className="flex items-start gap-3 bg-indigo-50/30 p-4 rounded-xl border border-indigo-100/50">
                                        <Activity className="w-5 h-5 text-indigo-500 shrink-0" />
                                        <p className="text-xs text-indigo-900/70 leading-relaxed font-medium">
                                            Datos actualizados según filtros de fecha aplicados.
                                        </p>
                                    </div>
                                </div>
                            </div>
                        </div>
                    ) : (
                        <div className="flex flex-col items-center justify-center py-20 bg-slate-50 rounded-2xl border border-dashed border-slate-300">
                            <div className="p-4 bg-white rounded-full shadow-sm mb-4">
                                <Search className="w-8 h-8 text-slate-400" />
                            </div>
                            <p className="text-slate-500 font-bold">No se encontraron derivaciones en este período.</p>
                            <p className="text-slate-400 text-xs">Intenta ampliando el rango de fechas.</p>
                        </div>
                    )}
                </div>



                {/* Efficiency Table */}
                <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
                    <div className="px-6 py-4 border-b border-slate-200 flex justify-between items-center">
                        <div>
                            <h3 className="font-bold text-slate-900">Operaciones por Cirujano</h3>
                            {renderCardFilterControls(isLocalCirujanos, setIsLocalCirujanos, periodCirujanos, setPeriodCirujanos, customRangeCirujanos, setCustomRangeCirujanos)}
                        </div>
                        <button
                            onClick={() => {
                                const exportData = efficiencyData.map(row => ({
                                    'Profesional': row.doctor,
                                    'Especialidad': row.specialty,
                                    'Programadas': row.scheduled,
                                    'Realizadas': row.performed,
                                    'Tiempo Promedio': row.avgTime
                                }));
                                const ws = utils.json_to_sheet(exportData);
                                const wb = utils.book_new();
                                utils.book_append_sheet(wb, ws, "Eficiencia_Cirujanos");
                                writeFile(wb, `Reporte_Cirujanos_${period.replace(' ', '_')}.xlsx`);
                            }}
                            className="px-4 py-2 bg-white text-slate-900 border border-slate-200 rounded-xl text-xs font-black uppercase tracking-tighter hover:bg-slate-50 hover:border-slate-300 transition-all flex items-center gap-2 shadow-sm active:scale-95"
                        >
                            <Download className="w-3.5 h-3.5" />
                            <span>Exportar Reporte</span>
                        </button>
                    </div>
                    <div className="overflow-x-auto">
                        <table className="w-full text-left">
                            <thead className="bg-slate-50 text-slate-500 text-xs uppercase font-bold tracking-wider">
                                <tr>
                                    <th className="px-6 py-4">Profesional</th>
                                    <th className="px-6 py-4">Especialidad</th>
                                    <th className="px-6 py-4 text-center">Programadas</th>
                                    <th className="px-6 py-4 text-center">Realizadas</th>
                                    <th className="px-6 py-4 text-center">Tiempo Promedio</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                                {efficiencyData.length > 0 ? (
                                    efficiencyData.map((row, idx) => (
                                        <tr
                                            key={idx}
                                            className="hover:bg-slate-50 cursor-pointer active:bg-slate-100 transition-colors group"
                                            onClick={() => setSelectedDocDetails({ doctor: row.doctor, surgeries: row.surgeries })}
                                        >
                                            <td className="px-6 py-4 font-bold text-slate-900 group-hover:text-indigo-600 transition-colors">
                                                <div className="flex items-center gap-2">
                                                    <User className="w-4 h-4 text-slate-300 group-hover:text-indigo-400 transition-colors" />
                                                    {row.doctor}
                                                </div>
                                            </td>
                                            <td className="px-6 py-4 text-sm text-slate-500">{row.specialty}</td>
                                            <td className="px-6 py-4 text-center text-sm font-medium">{row.scheduled}</td>
                                            <td className="px-6 py-4 text-center text-sm font-bold text-emerald-600">{row.performed}</td>
                                            <td className="px-6 py-4 text-center text-sm font-mono text-slate-600 bg-slate-50/50">{row.avgTime}</td>
                                        </tr>
                                    ))
                                ) : (
                                    <tr>
                                        <td colSpan={5} className="px-6 py-8 text-center text-slate-400 italic">No hay datos de eficiencia disponibles para el periodo seleccionado.</td>
                                    </tr>
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>

                {/* --- Predictive Analytics & Intelligence (SuperAdmin Only) --- */}
                {user?.role === 'SuperAdmin' && (
                    <div className="bg-slate-900 rounded-2xl p-8 text-white shadow-2xl relative overflow-hidden mt-12 pb-20">
                        {/* Decorative Background */}
                        <div className="absolute top-0 right-0 w-64 h-64 bg-indigo-500/10 blur-[100px] -mr-32 -mt-32"></div>

                        <div className="relative z-10">
                            <div className="flex items-center gap-4 mb-10">
                                <div className="p-3 bg-indigo-500/20 rounded-2xl border border-indigo-400/20">
                                    <BrainCircuit className="w-8 h-8 text-indigo-400" />
                                </div>
                                <div>
                                    <h3 className="text-xl font-black uppercase tracking-tight">Inteligencia Predictiva</h3>
                                    {renderCardFilterControls(isLocalPredictiva, setIsLocalPredictiva, periodPredictiva, setPeriodPredictiva, customRangePredictiva, setCustomRangePredictiva, true)}
                                    <p className="text-slate-400 text-[10px] font-black uppercase tracking-[0.2em]">Análisis de precisión y optimización</p>
                                </div>
                            </div>

                            <div className="grid grid-cols-1 lg:grid-cols-2 gap-12">
                                {/* Procedimientos con Desvío */}
                                <div>
                                    <div className="flex items-center justify-between mb-6">
                                        <h4 className="text-[10px] font-black text-indigo-300 uppercase tracking-[0.2em] flex items-center gap-2">
                                            <AlertCircle className="w-4 h-4" />
                                            Procedimientos con Mayor Desvío
                                        </h4>
                                        <button 
                                            onClick={() => setShowAllProceduresModal(true)}
                                            className="px-4 py-1.5 bg-indigo-500/10 hover:bg-indigo-500/20 text-indigo-300 border border-indigo-500/20 rounded-xl text-[10px] font-black uppercase tracking-widest transition-all active:scale-95 flex items-center gap-2"
                                        >
                                            <Database className="w-3 h-3" />
                                            Ver Todos ({predictiveStats.allDeviations?.length || 0})
                                        </button>
                                    </div>
                                    <div className="space-y-6">
                                        {predictiveStats.topDeviations.length > 0 ? predictiveStats.topDeviations.map((d, idx) => (
                                            <div 
                                                key={idx} 
                                                className="group cursor-pointer bg-white/[0.03] border border-white/5 hover:bg-white/10 hover:border-indigo-500/30 p-4 rounded-2xl transition-all active:scale-[0.98]"
                                                onClick={() => setSelectedProcedureDetails({ 
                                                    name: d.name, 
                                                    code: d.code, 
                                                    avgDuration: d.avg_total_time,
                                                    doctors: d.doctors,
                                                    relatedCodes: (d as any).relatedCodes 
                                                })}
                                            >
                                                <div className="flex justify-between items-start mb-3">
                                                    <div className="max-w-[70%]">
                                                        <div className="flex items-center gap-2 flex-wrap mb-1">
                                                            <p className="text-sm font-black text-white group-hover:text-indigo-300 transition-colors uppercase leading-tight">{d.name}</p>
                                                            <span className="text-[9px] bg-indigo-500/20 text-indigo-400 px-2 py-0.5 rounded-full border border-indigo-400/20 font-mono font-bold">UNIFICADO: {d.code}</span>
                                                        </div>
                                                        <p className="text-[10px] text-slate-500 font-bold uppercase tracking-widest">
                                                            Basado en {d.count} {d.count === 1 ? 'caso' : 'casos'} | Máx Desvío: +{d.max}m
                                                        </p>
                                                    </div>
                                                    <div className="text-right">
                                                        <span className="text-indigo-400 font-mono font-black text-2xl block leading-none">+{d.avg}m</span>
                                                        <span className="text-[8px] text-slate-500 font-black uppercase tracking-tighter mt-1 block">DESVÍO PROM.</span>
                                                    </div>
                                                </div>
                                                <div className="h-1.5 bg-slate-800 rounded-full overflow-hidden">
                                                    <div
                                                        className="h-full bg-gradient-to-r from-indigo-600 to-indigo-400 rounded-full shadow-[0_0_8px_rgba(79,70,229,0.4)]"
                                                        style={{ width: `${Math.min(100, (d.avg / 60) * 100)}%` }}
                                                    ></div>
                                                </div>
                                            </div>
                                        )) : (
                                            <p className="text-slate-500 italic text-sm py-4">Sin datos suficientes para calcular desvíos.</p>
                                        )}
                                    </div>
                                </div>

                                {/* Gráfico de Precisión */}
                                <div className="bg-slate-800/80 rounded-2xl p-8 border border-white/5 shadow-inner">
                                    <h4 className="text-[10px] font-black text-indigo-300 uppercase tracking-[0.2em] mb-8 flex items-center gap-2">
                                        <TrendingUp className="w-4 h-4" />
                                        Comparativa: Tiempo Planeado vs Ejecutado
                                    </h4>
                                    <div className="h-56 flex items-end gap-3 px-2 border-b border-slate-700/50 pb-6">
                                        {predictiveStats.accuracyData.map((d, idx) => {
                                            const maxDim = Math.max(d.estimated, d.actual, 10);
                                            return (
                                                <div key={idx} className="flex-1 flex flex-col items-center gap-2 group relative">
                                                    {/* Tooltip Mejorado */}
                                                    <div className="absolute -top-20 left-1/2 -translate-x-1/2 bg-slate-900 border border-indigo-500/50 text-[10px] px-4 py-3 rounded-2xl opacity-0 group-hover:opacity-100 transition-all scale-90 group-hover:scale-100 z-50 shadow-[0_20px_40px_rgba(0,0,0,0.5)] pointer-events-none mb-4 min-w-[180px]">
                                                        <p className="text-indigo-400 font-black uppercase mb-1 truncate">{d.label}</p>
                                                        <div className="flex justify-between items-center mb-2">
                                                            <span className="text-slate-500 font-bold uppercase text-[8px]">Fecha: {d.date}</span>
                                                            <span className={`font-black px-1.5 py-0.5 rounded text-[9px] ${d.deviation > 0 ? 'bg-red-500/20 text-red-400' : 'bg-emerald-500/20 text-emerald-400'}`}>
                                                                {d.deviation > 0 ? `+${d.deviation}` : d.deviation}m
                                                            </span>
                                                        </div>
                                                        <div className="grid grid-cols-2 gap-4 pt-2 border-t border-white/5 text-[9px]">
                                                            <div>
                                                                <p className="text-slate-500 uppercase font-bold text-[7px]">Planeado</p>
                                                                <p className="text-white font-mono">{d.estimated}m</p>
                                                            </div>
                                                            <div>
                                                                <p className="text-slate-500 uppercase font-bold text-[7px]">Ejecutado</p>
                                                                <p className="text-white font-mono">{d.actual}m</p>
                                                            </div>
                                                        </div>
                                                    </div>

                                                    <div className="w-full flex justify-center items-end gap-1.5 h-32">
                                                        {/* Barra Estimado */}
                                                        <div 
                                                            className="w-2.5 bg-slate-700/50 rounded-t-lg transition-all duration-500 group-hover:bg-slate-600" 
                                                            style={{ height: `${(d.estimated / maxDim) * 100}%` }}
                                                        ></div>
                                                        {/* Barra Real */}
                                                        <div 
                                                            className={`w-2.5 rounded-t-lg transition-all duration-700 delay-100 group-hover:scale-y-105 ${d.deviation > 15 ? 'bg-indigo-400' : 'bg-indigo-600'}`} 
                                                            style={{ 
                                                                height: `${(d.actual / maxDim) * 100}%`,
                                                                boxShadow: d.deviation > 15 ? '0 0 15px rgba(129, 140, 248, 0.3)' : 'none'
                                                            }}
                                                        ></div>
                                                    </div>
                                                    <span className="text-[8px] font-bold text-slate-500 uppercase tracking-tighter">{d.date}</span>
                                                </div>
                                            );
                                        })}
                                    </div>
                                    <div className="flex justify-center gap-8 mt-6">
                                        <div className="flex items-center gap-2">
                                            <div className="w-2.5 h-2.5 bg-slate-700/50 rounded-sm"></div>
                                            <span className="text-[9px] text-slate-400 font-black uppercase tracking-widest">Tiempo Planeado</span>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <div className="w-2.5 h-2.5 bg-indigo-500 rounded-sm shadow-[0_0_10px_rgba(99,102,241,0.5)]"></div>
                                            <span className="text-[9px] text-slate-400 font-black uppercase tracking-widest">Tiempo Ejecutado</span>
                                        </div>
                                    </div>
                                    <div className="mt-8 p-5 bg-indigo-500/5 rounded-2xl border border-indigo-500/10">
                                        <div className="flex gap-4 items-center">
                                            <div className="size-10 bg-indigo-500/10 rounded-xl flex items-center justify-center text-indigo-400 border border-indigo-500/20">
                                                <Zap className="w-5 h-5" />
                                            </div>
                                            <div>
                                                <p className="text-[10px] text-slate-500 font-black uppercase tracking-widest mb-0.5">Diagnóstico IA</p>
                                                <p className="text-xs text-indigo-100/80 leading-relaxed font-medium">
                                                    El desvío promedio actual es de <span className="text-white font-black underline decoration-indigo-500/50 underline-offset-4">+{predictiveStats.avgDeviation} minutos</span>. 
                                                    Los procedimientos resaltados en rojo presentan anomalías de planificación constantes.
                                                </p>
                                            </div>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                )}

                {/* Casuística por Procedimiento (Análisis Global Unificado v3.3.1) */}
                <div className="bg-white rounded-[2.5rem] p-10 border border-slate-200 shadow-xl shadow-slate-200/20 mb-12 mt-12 relative overflow-hidden">
                    {/* Decorative Background Element */}
                    <div className="absolute top-0 right-0 w-96 h-96 bg-emerald-500/5 blur-[120px] -mr-48 -mt-48 rounded-full"></div>

                    <div className="flex flex-col md:flex-row md:items-center justify-between gap-6 mb-12 relative z-10">
                        <div className="flex items-center gap-6">
                            <div className="p-4 bg-emerald-500/10 rounded-[2rem] text-emerald-600 border border-emerald-500/10 shadow-inner">
                                <Activity className="w-8 h-8" />
                            </div>
                            <div>
                                <h3 className="text-2xl font-black text-slate-900 uppercase tracking-tighter leading-none mb-2">Casuística por Procedimiento</h3>
                                {renderCardFilterControls(isLocalCasuistica, setIsLocalCasuistica, periodCasuistica, setPeriodCasuistica, customRangeCasuistica, setCustomRangeCasuistica)}
                                <div className="flex items-center gap-2">
                                    <span className="text-emerald-600 font-black text-[10px] uppercase tracking-widest bg-emerald-50 py-0.5 px-2 rounded-full">Inteligencia de Datos</span>
                                    <span className="w-1 h-1 rounded-full bg-slate-300"></span>
                                    <p className="text-slate-400 text-[10px] font-black uppercase tracking-[0.2em]">Frecuencia y Distribución Histórica Unificada</p>
                                </div>
                            </div>
                        </div>

                            <div className="flex flex-wrap items-center gap-4">
                                {/* Botón de exportación a Excel */}
                                <button
                                    onClick={exportCasuistryToExcel}
                                    className="flex items-center gap-2 px-4 py-2 bg-emerald-500 hover:bg-emerald-600 text-white rounded-lg text-[10px] font-black uppercase tracking-wider transition-all duration-300 shadow-sm shadow-emerald-500/20 active:scale-95"
                                >
                                    <Database className="w-3.5 h-3.5" />
                                    Exportar Tabla
                                </button>
                                
                                {/* Toggle for chart view mode */}
                                <div className="bg-slate-100 p-1.5 rounded-xl flex gap-1 border border-slate-200/50">
                                    <button
                                        onClick={() => setCasuistryMode('Frecuencia')}
                                        className={`px-4 py-2 rounded-lg text-[10px] font-black uppercase tracking-wider transition-all duration-300 ${casuistryMode === 'Frecuencia' ? 'bg-white text-emerald-600 shadow-sm' : 'text-slate-500 hover:text-slate-900'}`}
                                    >
                                        Frecuencia
                                    </button>
                                    <button
                                        onClick={() => setCasuistryMode('Relacion')}
                                        className={`px-4 py-2 rounded-lg text-[10px] font-black uppercase tracking-wider transition-all duration-300 ${casuistryMode === 'Relacion' ? 'bg-white text-indigo-600 shadow-sm' : 'text-slate-500 hover:text-slate-900'}`}
                                    >
                                        Cantidad vs Duración
                                    </button>
                                </div>
                                
                                <div className="bg-slate-50 px-6 py-3 rounded-2xl border border-slate-100 flex items-center gap-4">
                                <div className="text-right">
                                    <p className="text-[10px] text-slate-400 font-black uppercase tracking-widest">Muestra Total</p>
                                    <p className="text-xl font-black text-slate-900 leading-none">
                                        {procedureCasuistry.reduce((acc, p) => acc + p.count, 0)} <span className="text-[10px] text-slate-500">Eventos</span>
                                    </p>
                                </div>
                                <div className="w-px h-8 bg-slate-200"></div>
                                <div className="p-2 bg-white rounded-xl shadow-sm">
                                    <Search className="w-4 h-4 text-emerald-500" />
                                </div>
                            </div>
                        </div>
                    </div>

                    {procedureCasuistry.length > 0 ? (
                        <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 relative z-10">
                            {/* Gráfico Principal Mejorado */}
                            <div className="lg:col-span-8">
                                {/* Pagination controls */}
                                {(() => {
                                    const PAGE_SIZE = 15;
                                    const totalPages = Math.ceil(procedureCasuistry.length / PAGE_SIZE);
                                    const pagedData = procedureCasuistry.slice(casuistryPage * PAGE_SIZE, (casuistryPage + 1) * PAGE_SIZE);
                                    // Dominios fijos globales para mantener la escala constante entre páginas
                                    const globalMaxCount = Math.max(...procedureCasuistry.map(p => p.count), 1);
                                    const globalMaxDuration = Math.max(...procedureCasuistry.map(p => (p as any).avgDuration || 0), 1);
                                    return (
                                        <>
                                            {totalPages > 1 && (
                                                <div className="flex items-center justify-between mb-3 px-1">
                                                    <button
                                                        disabled={casuistryPage === 0}
                                                        onClick={() => setCasuistryPage(p => p - 1)}
                                                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-[10px] font-black uppercase tracking-wider border transition-all disabled:opacity-30 disabled:cursor-not-allowed bg-white border-slate-200 text-slate-600 hover:bg-indigo-50 hover:border-indigo-300 hover:text-indigo-700"
                                                    >
                                                        <ChevronLeft className="w-3.5 h-3.5" /> Anterior
                                                    </button>
                                                    <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest">
                                                        Página {casuistryPage + 1} de {totalPages}
                                                        <span className="ml-2 text-slate-300">·</span>
                                                        <span className="ml-2 text-slate-500">{procedureCasuistry.length} procedimientos</span>
                                                    </span>
                                                    <button
                                                        disabled={casuistryPage >= totalPages - 1}
                                                        onClick={() => setCasuistryPage(p => p + 1)}
                                                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-[10px] font-black uppercase tracking-wider border transition-all disabled:opacity-30 disabled:cursor-not-allowed bg-white border-slate-200 text-slate-600 hover:bg-indigo-50 hover:border-indigo-300 hover:text-indigo-700"
                                                    >
                                                        Siguiente <ChevronRight className="w-3.5 h-3.5" />
                                                    </button>
                                                </div>
                                            )}
                                            <div className="h-[450px] w-full bg-slate-50/50 rounded-3xl p-6 border border-slate-100/50">
                                                <ResponsiveContainer width="100%" height="100%">
                                                    {casuistryMode === 'Frecuencia' ? (
                                                        <BarChart 
                                                            data={pagedData} 
                                                            layout="vertical" 
                                                            margin={{ left: 20, right: 60, top: 20, bottom: 20 }}
                                                            onClick={(data) => {
                                                                if (data && data.activePayload) {
                                                                    const item = data.activePayload[0].payload;
                                                                    setSelectedProcedureDetails({
                                                                        name: item.name,
                                                                        code: item.code,
                                                                        avgDuration: item.avgDuration,
                                                                        doctors: item.doctors,
                                                                        relatedCodes: Object.entries(nomencladorMapping.mapping)
                                                                            .filter(([orig, unified]) => unified === item.code)
                                                                            .map(([orig]) => orig)
                                                                    });
                                                                }
                                                            }}
                                            >
                                                <CartesianGrid strokeDasharray="8 8" horizontal={false} stroke="#e2e8f0" />
                                                <XAxis type="number" hide domain={[0, globalMaxCount]} />
                                                <YAxis 
                                                    dataKey="name" 
                                                    type="category" 
                                                    width={1} 
                                                    hide
                                                />
                                                <Tooltip 
                                                    cursor={{ fill: 'rgba(16, 185, 129, 0.05)', radius: 12 }}
                                                    content={({ active, payload }) => {
                                                        if (active && payload && payload.length) {
                                                            const data = payload[0].payload;
                                                            return (
                                                                <div className="bg-white p-4 rounded-2xl shadow-2xl border border-slate-100 animate-in fade-in zoom-in duration-200">
                                                                    <p className="text-[10px] font-black text-emerald-600 uppercase tracking-widest mb-1">Procedimiento</p>
                                                                    <p className="text-sm font-black text-slate-900 mb-3 leading-tight">{data.name}</p>
                                                                    <div className="flex gap-4 pt-3 border-t border-slate-50">
                                                                        <div>
                                                                            <p className="text-[8px] text-slate-400 font-bold uppercase">Volumen</p>
                                                                            <p className="text-lg font-black text-slate-900">{data.count}</p>
                                                                        </div>
                                                                        <div>
                                                                            <p className="text-[8px] text-slate-400 font-bold uppercase">Participación</p>
                                                                            <p className="text-lg font-black text-emerald-600">{data.percentage}%</p>
                                                                        </div>
                                                                    </div>
                                                                    <p className="mt-3 text-[8px] text-slate-400 font-black uppercase tracking-tighter italic">Click para ver distribución x médico</p>
                                                                </div>
                                                            );
                                                        }
                                                        return null;
                                                    }}
                                                />
                                                <Bar 
                                                    dataKey="count" 
                                                    radius={[0, 12, 12, 0]} 
                                                    barSize={32}
                                                    className="cursor-pointer"
                                                >
                                                    {pagedData.map((entry, index) => (
                                                        <Cell 
                                                            key={`cell-${index}`} 
                                                            fill={`url(#barGradientCasuistry-${index})`}
                                                            className="hover:opacity-80 transition-opacity"
                                                        />
                                                    ))}
                                                </Bar>
                                                <defs>
                                                    {pagedData.map((_, index) => (
                                                        <linearGradient key={`grad-${index}`} id={`barGradientCasuistry-${index}`} x1="0" y1="0" x2="1" y2="0">
                                                            <stop offset="0%" stopColor="#10b981" stopOpacity={0.8} />
                                                            <stop offset="100%" stopColor="#059669" stopOpacity={1} />
                                                        </linearGradient>
                                                    ))}
                                                </defs>
                                            </BarChart>
                                        ) : (
                                            /* Combo Chart: Bar (cantidad) + Line (tiempo promedio) */
                                            <ComposedChart
                                                data={pagedData}
                                                margin={{ top: 20, right: 50, bottom: 60, left: 10 }}
                                                onClick={(data) => {
                                                    if (data && data.activePayload && data.activePayload.length) {
                                                        const item = data.activePayload[0].payload;
                                                        setSelectedProcedureDetails({
                                                            name: item.name,
                                                            code: item.code,
                                                            avgDuration: item.avgDuration,
                                                            doctors: item.doctors,
                                                            relatedCodes: Object.entries(nomencladorMapping.mapping)
                                                                .filter(([, unified]) => unified === item.code)
                                                                .map(([orig]) => orig)
                                                        });
                                                    }
                                                }}
                                            >
                                                <defs>
                                                    <linearGradient id="comboBarGradient" x1="0" y1="0" x2="0" y2="1">
                                                        <stop offset="0%" stopColor="#6366f1" stopOpacity={0.9} />
                                                        <stop offset="100%" stopColor="#818cf8" stopOpacity={0.5} />
                                                    </linearGradient>
                                                </defs>
                                                <CartesianGrid strokeDasharray="8 8" stroke="#e2e8f0" vertical={false} />
                                                <XAxis
                                                    dataKey="code"
                                                    stroke="#94a3b8"
                                                    fontSize={9}
                                                    tickLine={false}
                                                    axisLine={false}
                                                    angle={-40}
                                                    textAnchor="end"
                                                    interval={0}
                                                    height={56}
                                                    tick={{ fontWeight: 700, fill: '#475569' }}
                                                />
                                                {/* Left Y: Cantidad */}
                                                <YAxis
                                                    yAxisId="left"
                                                    stroke="#6366f1"
                                                    fontSize={9}
                                                    tickLine={false}
                                                    axisLine={false}
                                                    domain={[0, globalMaxCount]}
                                                    tick={{ fontWeight: 700, fill: '#6366f1' }}
                                                    label={{ value: 'Cant. cirugías', angle: -90, position: 'insideLeft', offset: 10, fontSize: 9, fill: '#6366f1', fontWeight: '800' }}
                                                />
                                                {/* Right Y: Tiempo promedio */}
                                                <YAxis
                                                    yAxisId="right"
                                                    orientation="right"
                                                    stroke="#f59e0b"
                                                    fontSize={9}
                                                    tickLine={false}
                                                    axisLine={false}
                                                    unit=" m"
                                                    domain={[0, globalMaxDuration]}
                                                    tick={{ fontWeight: 700, fill: '#f59e0b' }}
                                                    label={{ value: 'Tiempo prom.', angle: 90, position: 'insideRight', offset: 10, fontSize: 9, fill: '#f59e0b', fontWeight: '800' }}
                                                />
                                                <Tooltip
                                                    cursor={{ fill: 'rgba(99,102,241,0.05)', radius: 8 }}
                                                    content={({ active, payload }) => {
                                                        if (active && payload && payload.length) {
                                                            const d = payload[0].payload;
                                                            return (
                                                                <div className="bg-white p-4 rounded-2xl shadow-2xl border border-slate-100 animate-in fade-in zoom-in duration-200 max-w-[300px]">
                                                                    <p className="text-[9px] font-black text-indigo-500 uppercase tracking-widest mb-0.5">{d.code}</p>
                                                                    <p className="text-sm font-black text-slate-900 mb-3 leading-tight">{d.name}</p>
                                                                    <div className="flex gap-5 pt-3 border-t border-slate-100">
                                                                        <div>
                                                                            <p className="text-[8px] text-slate-400 font-bold uppercase">Cant. Cirugías</p>
                                                                            <p className="text-xl font-black text-indigo-600">{d.count}</p>
                                                                        </div>
                                                                        <div>
                                                                            <p className="text-[8px] text-slate-400 font-bold uppercase">Tiempo Promedio</p>
                                                                            <p className="text-xl font-black text-amber-500">{d.avgDuration} min</p>
                                                                        </div>
                                                                        <div>
                                                                            <p className="text-[8px] text-slate-400 font-bold uppercase">Participación</p>
                                                                            <p className="text-xl font-black text-slate-700">{d.percentage}%</p>
                                                                        </div>
                                                                    </div>
                                                                    <p className="mt-3 text-[8px] text-slate-400 font-black uppercase tracking-tighter italic">Click para ver distribución x médico</p>
                                                                </div>
                                                            );
                                                        }
                                                        return null;
                                                    }}
                                                />
                                                <Legend
                                                    verticalAlign="top"
                                                    align="right"
                                                    wrapperStyle={{ fontSize: 9, fontWeight: 800, paddingBottom: 8 }}
                                                    formatter={(value) => value === 'count' ? 'Cantidad' : 'Tiempo prom. (min)'}
                                                />
                                                <Bar
                                                    yAxisId="left"
                                                    dataKey="count"
                                                    name="count"
                                                    fill="url(#comboBarGradient)"
                                                    radius={[8, 8, 0, 0]}
                                                    barSize={28}
                                                    className="cursor-pointer"
                                                />
                                                <Line
                                                    yAxisId="right"
                                                    type="monotone"
                                                    dataKey="avgDuration"
                                                    name="avgDuration"
                                                    stroke="#f59e0b"
                                                    strokeWidth={2.5}
                                                    dot={{ fill: '#f59e0b', r: 5, strokeWidth: 2, stroke: 'white' }}
                                                    activeDot={{ r: 7, stroke: '#f59e0b', strokeWidth: 2, fill: 'white' }}
                                                    className="cursor-pointer"
                                                />
                                            </ComposedChart>
                                        )}
                                    </ResponsiveContainer>
                                </div>
                                        </>
                                    );
                                })()
                                }
                            </div>

                            {/* Ranking Lateral Premium */}
                            <div className="lg:col-span-4 space-y-6">
                                <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-[0.25em] mb-6 flex items-center gap-2">
                                    <TrendingUp className="w-4 h-4 text-emerald-500" />
                                    Procedimientos Principales
                                </h4>
                                <div className="space-y-3 overflow-y-auto max-h-[380px] pr-2 scrollbar-thin">
                                    {procedureCasuistry.map((p, idx) => (
                                        <div 
                                            key={idx} 
                                            className="group flex items-center justify-between p-4 bg-slate-50 hover:bg-white hover:shadow-xl hover:shadow-slate-200/50 border border-transparent hover:border-emerald-500/20 rounded-2xl transition-all cursor-pointer active:scale-95"
                                            onClick={() => setSelectedProcedureDetails({
                                                name: p.name,
                                                code: p.code,
                                                avgDuration: (p as any).avgDuration,
                                                doctors: (p as any).doctors,
                                                relatedCodes: Object.entries(nomencladorMapping.mapping)
                                                    .filter(([orig, unified]) => unified === p.code)
                                                    .map(([orig]) => orig)
                                            })}
                                        >
                                            <div className="flex items-center gap-4 overflow-hidden">
                                                <div className="size-10 rounded-xl bg-white border border-slate-200 flex items-center justify-center text-sm font-black text-slate-400 group-hover:bg-emerald-600 group-hover:text-white group-hover:border-emerald-600 transition-all shadow-sm">
                                                    {idx + 1}
                                                </div>
                                                <div className="overflow-hidden">
                                                    <p className="text-xs font-black text-slate-900 truncate group-hover:text-emerald-700 transition-colors uppercase tracking-tight" title={p.name}>
                                                        {p.name}
                                                    </p>
                                                    <p className="text-[9px] text-slate-400 font-bold uppercase tracking-widest mt-0.5">Código: {p.code}</p>
                                                </div>
                                            </div>
                                            <div className="text-right pl-4 shrink-0">
                                                <div className="text-base font-black text-slate-900 leading-none">{p.count} <span className="text-[9px] text-slate-400 font-normal">cir.</span></div>
                                                <div className="text-[10px] font-black text-indigo-600 uppercase mt-1">{p.avgDuration} min</div>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        </div>
                    ) : (
                        <div className="flex flex-col items-center justify-center py-24 bg-slate-50 rounded-[2rem] border-2 border-dashed border-slate-200">
                            <div className="p-6 bg-white rounded-3xl shadow-xl shadow-slate-200/50 mb-6">
                                <Activity className="w-10 h-10 text-slate-300" />
                            </div>
                            <p className="text-slate-500 font-black uppercase tracking-widest text-sm">Sin registros de casuística</p>
                            <p className="text-slate-400 text-xs mt-2 font-medium">No se detectaron cirugías finalizadas en el período seleccionado.</p>
                        </div>
                    )}
                </div>

                    </>
                )}
            </div>

            {/* Modal: Desglose de Cirugías Contempladas y Diferencia (Planificadas vs Realizadas) */}
            {volumeModalOpen && (() => {
                const allSurgeries = card1Data.surgeries || currentPeriodSurgeries || [];
                const todayStart = new Date();
                todayStart.setHours(0, 0, 0, 0);
                const completedSurgeries = allSurgeries.filter((s: any) => s.status === 'completed');
                const effectiveSurgeries = allSurgeries.filter((s: any) => s.status === 'completed' || isActiveScheduledFromToday(s, todayStart));
                const differenceSurgeries = allSurgeries.filter((s: any) => s.status !== 'completed');
                const suspendedCount = differenceSurgeries.filter((s: any) => s.status === 'suspended').length;
                const scheduledPendingCount = differenceSurgeries.filter((s: any) => s.status === 'scheduled').length;

                let displayList = volumeModalFilter === 'completed'
                    ? completedSurgeries
                    : volumeModalFilter === 'effective'
                        ? effectiveSurgeries
                        : volumeModalFilter === 'difference'
                            ? differenceSurgeries
                            : allSurgeries;

                if (volumeModalSearch.trim()) {
                    const q = volumeModalSearch.toLowerCase().trim();
                    displayList = displayList.filter((s: any) =>
                        (s.patients?.full_name || '').toLowerCase().includes(q) ||
                        (s.doctors?.full_name || '').toLowerCase().includes(q) ||
                        (s.procedure_name || '').toLowerCase().includes(q) ||
                        (s.suspension_reason || '').toLowerCase().includes(q)
                    );
                }

                return (
                    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-in fade-in duration-200">
                        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-5xl overflow-hidden flex flex-col max-h-[90vh] animate-in zoom-in-95 duration-200">
                            {/* Modal Header */}
                            <div className="px-8 py-5 bg-slate-50 border-b border-slate-200 flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
                                <div>
                                    <div className="flex items-center gap-3">
                                        <div className="p-2.5 bg-indigo-50 rounded-xl text-indigo-600 border border-indigo-100">
                                            <CalendarDays className="w-6 h-6" />
                                        </div>
                                        <div>
                                            <h3 className="text-xl font-black text-slate-900 tracking-tight">Cirugías Contempladas en el Período</h3>
                                            <p className="text-xs text-slate-500 font-bold mt-0.5">
                                                {isLocalVolumen ? `Filtro Local (${periodVolumen})` : `Período Global (${period})`} • {allSurgeries.length} programadas en total
                                            </p>
                                        </div>
                                    </div>
                                </div>
                                <div className="flex items-center gap-3 w-full md:w-auto justify-end">
                                    <button
                                        onClick={() => exportVolumeSurgeriesToExcel(displayList, volumeModalFilter)}
                                        className="px-4 py-2 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200 rounded-xl text-xs font-bold flex items-center gap-2 transition-all active:scale-95"
                                        title="Descargar este listado a Excel"
                                    >
                                        <FileSpreadsheet className="w-4 h-4" />
                                        <span>Exportar Excel</span>
                                    </button>
                                    <button
                                        onClick={() => {
                                            setVolumeModalOpen(false);
                                            setVolumeModalSearch('');
                                        }}
                                        className="p-2 hover:bg-slate-200 rounded-full transition-colors text-slate-400 hover:text-slate-900"
                                    >
                                        <X className="w-6 h-6" />
                                    </button>
                                </div>
                            </div>

                            {/* Subheader: Tabs and Search */}
                            <div className="px-8 py-3 bg-white border-b border-slate-100 flex flex-col md:flex-row justify-between items-start md:items-center gap-3">
                                <div className="flex items-center gap-2 bg-slate-100 p-1 rounded-xl">
                                    <button
                                        onClick={() => setVolumeModalFilter('all')}
                                        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${
                                            volumeModalFilter === 'all'
                                                ? 'bg-white text-indigo-700 shadow-sm'
                                                : 'text-slate-500 hover:text-slate-800'
                                        }`}
                                    >
                                        <span>Todas las Programadas</span>
                                        <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-black ${
                                            volumeModalFilter === 'all' ? 'bg-indigo-100 text-indigo-700' : 'bg-slate-200 text-slate-600'
                                        }`}>
                                            {allSurgeries.length}
                                        </span>
                                    </button>
                                    <button
                                        onClick={() => setVolumeModalFilter('completed')}
                                        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${
                                            volumeModalFilter === 'completed'
                                                ? 'bg-white text-emerald-700 shadow-sm'
                                                : 'text-slate-500 hover:text-slate-800'
                                        }`}
                                    >
                                        <span className="w-2 h-2 rounded-full bg-emerald-500"></span>
                                        <span>Realizadas</span>
                                        <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-black ${
                                            volumeModalFilter === 'completed' ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'
                                        }`}>
                                            {completedSurgeries.length}
                                        </span>
                                    </button>
                                    <button
                                        onClick={() => setVolumeModalFilter('effective')}
                                        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${
                                            volumeModalFilter === 'effective'
                                                ? 'bg-white text-sky-700 shadow-sm'
                                                : 'text-slate-500 hover:text-slate-800'
                                        }`}
                                    >
                                        <span className="w-2 h-2 rounded-full bg-sky-500"></span>
                                        <span>Efectivas Esperadas</span>
                                        <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-black ${
                                            volumeModalFilter === 'effective' ? 'bg-sky-100 text-sky-700' : 'bg-slate-200 text-slate-600'
                                        }`}>
                                            {effectiveSurgeries.length}
                                        </span>
                                    </button>
                                    <button
                                        onClick={() => setVolumeModalFilter('difference')}
                                        className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${
                                            volumeModalFilter === 'difference'
                                                ? 'bg-white text-amber-800 shadow-sm'
                                                : 'text-slate-500 hover:text-slate-800'
                                        }`}
                                    >
                                        <span className="w-2 h-2 rounded-full bg-amber-500"></span>
                                        <span>Diferencia / No Concretadas</span>
                                        <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-black ${
                                            volumeModalFilter === 'difference' ? 'bg-amber-100 text-amber-800' : 'bg-slate-200 text-slate-600'
                                        }`}>
                                            {differenceSurgeries.length}
                                        </span>
                                    </button>
                                </div>

                                <div className="relative w-full md:w-72">
                                    <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                                    <input
                                        type="text"
                                        placeholder="Buscar paciente, médico o procedimiento..."
                                        value={volumeModalSearch}
                                        onChange={(e) => setVolumeModalSearch(e.target.value)}
                                        className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-9 pr-4 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:bg-white focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none transition-all"
                                    />
                                    {volumeModalSearch && (
                                        <button
                                            onClick={() => setVolumeModalSearch('')}
                                            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                                        >
                                            <X className="w-3.5 h-3.5" />
                                        </button>
                                    )}
                                </div>
                            </div>

                            {/* Efectivas Esperadas Explanation Banner (if in effective tab) */}
                            {volumeModalFilter === 'effective' && (
                                <div className="px-8 py-2.5 bg-sky-50/80 border-b border-sky-100 flex flex-col md:flex-row justify-between items-start md:items-center gap-2 text-xs text-sky-950 font-medium">
                                    <div className="flex items-center gap-2">
                                        <span className="material-symbols-outlined text-sky-600 text-base shrink-0">verified</span>
                                        <span>
                                            Proyección de <strong>{effectiveSurgeries.length} cirugías</strong> que deberían completarse en el período (realizadas + programadas activas de hoy en adelante; excluye suspendidas, canceladas y vencidas sin cerrar).
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-2 text-[11px]">
                                        <span className="bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-md font-bold">
                                            {completedSurgeries.length} ya realizadas
                                        </span>
                                        <span className="bg-sky-100 text-sky-800 px-2 py-0.5 rounded-md font-bold">
                                            {effectiveSurgeries.filter((s: any) => s.status !== 'completed').length} programadas activas en agenda
                                        </span>
                                    </div>
                                </div>
                            )}

                            {/* Difference Explanation Banner (if in difference tab) */}
                            {volumeModalFilter === 'difference' && (
                                <div className="px-8 py-2.5 bg-amber-50/80 border-b border-amber-100 flex items-center justify-between text-xs text-amber-900 font-medium">
                                    <div className="flex items-center gap-2">
                                        <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
                                        <span>
                                            Estas <strong>{differenceSurgeries.length} cirugías</strong> marcan la brecha entre las {allSurgeries.length} programadas y las {completedSurgeries.length} realizadas.
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-3 text-[11px]">
                                        <span className="bg-red-100 text-red-700 px-2 py-0.5 rounded-md font-bold">
                                            {suspendedCount} suspendidas
                                        </span>
                                        <span className="bg-blue-100 text-blue-700 px-2 py-0.5 rounded-md font-bold">
                                            {scheduledPendingCount} programadas sin completar
                                        </span>
                                    </div>
                                </div>
                            )}

                            {/* Modal Table Content */}
                            <div className="overflow-y-auto flex-1 p-0 custom-scrollbar">
                                <table className="w-full text-left border-collapse">
                                    <thead className="sticky top-0 bg-white border-b border-slate-200 shadow-xs z-10">
                                        <tr className="text-[10px] uppercase font-black text-slate-400 tracking-widest">
                                            <th className="px-6 py-3">Fecha</th>
                                            <th className="px-6 py-3">Paciente</th>
                                            <th className="px-6 py-3">Cirujano / Especialidad</th>
                                            <th className="px-6 py-3">Procedimiento</th>
                                            <th className="px-6 py-3">Quirófano</th>
                                            <th className="px-6 py-3 text-right">Estado</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100">
                                        {displayList.map((s: any) => {
                                            const or = rawOrs.find((o: any) => o.id === s.operating_room_id);
                                            return (
                                                <tr key={s.id} className="hover:bg-slate-50 transition-colors">
                                                    <td className="px-6 py-3.5 text-xs font-mono text-slate-600 whitespace-nowrap">
                                                        {s.surgery_date ? format(new Date(s.surgery_date + 'T12:00:00'), 'dd/MM/yyyy') : 'N/A'}
                                                    </td>
                                                    <td className="px-6 py-3.5">
                                                        <p className="font-bold text-slate-900 text-sm">{s.patients?.full_name || 'Desconocido'}</p>
                                                        <p className="text-[10px] text-slate-400 font-mono">#{s.id?.slice(0, 8)}</p>
                                                    </td>
                                                    <td className="px-6 py-3.5">
                                                        <p className="font-bold text-slate-800 text-xs">{s.doctors?.full_name || 'Sin Asignar'}</p>
                                                        <p className="text-[10px] text-slate-400">{s.doctors?.specialty || 'General'}</p>
                                                    </td>
                                                    <td className="px-6 py-3.5 text-xs text-slate-700 max-w-xs truncate" title={s.procedure_name}>
                                                        {s.procedure_name || 'Sin especificar'}
                                                    </td>
                                                    <td className="px-6 py-3.5 text-xs text-slate-600">
                                                        <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 text-[11px] font-medium">
                                                            {or ? or.name : 'Sin asignar'}
                                                        </span>
                                                    </td>
                                                    <td className="px-6 py-3.5 text-right">
                                                        <div className="flex flex-col items-end gap-0.5">
                                                            <span className={`inline-flex px-2 py-0.5 rounded text-[10px] font-black uppercase tracking-wider ${
                                                                s.status === 'completed'
                                                                    ? 'bg-emerald-100 text-emerald-700 ring-1 ring-emerald-200'
                                                                    : s.status === 'suspended'
                                                                        ? 'bg-red-100 text-red-700 ring-1 ring-red-200'
                                                                        : s.status === 'cancelled'
                                                                            ? 'bg-slate-200 text-slate-700 ring-1 ring-slate-300'
                                                                            : 'bg-blue-100 text-blue-700 ring-1 ring-blue-200'
                                                            }`}>
                                                                {s.status === 'completed' ? 'Realizada' : s.status === 'suspended' ? 'Suspendida' : s.status === 'cancelled' ? 'Cancelada' : 'Programada'}
                                                            </span>
                                                            {s.status === 'suspended' && s.suspension_reason && (
                                                                <span className="text-[10px] text-red-600 font-medium max-w-[200px] truncate" title={s.suspension_reason}>
                                                                    {s.suspension_reason}
                                                                </span>
                                                            )}
                                                        </div>
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                        {displayList.length === 0 && (
                                            <tr>
                                                <td colSpan={6} className="text-center py-12 text-slate-400 text-xs italic">
                                                    No se encontraron cirugías con los criterios seleccionados.
                                                </td>
                                            </tr>
                                        )}
                                    </tbody>
                                </table>
                            </div>

                            {/* Modal Footer */}
                            <div className="px-8 py-4 bg-white border-t border-slate-100 flex justify-between items-center">
                                <span className="text-xs text-slate-500 font-bold">
                                    Mostrando {displayList.length} de {allSurgeries.length} cirugías
                                </span>
                                <button
                                    onClick={() => {
                                        setVolumeModalOpen(false);
                                        setVolumeModalSearch('');
                                    }}
                                    className="px-6 py-2.5 bg-slate-900 text-white text-xs font-black uppercase tracking-wider rounded-xl hover:bg-slate-800 transition-all active:scale-95 shadow-md"
                                >
                                    Cerrar
                                </button>
                            </div>
                        </div>
                    </div>
                );
            })()}

            {/* Modal de Puntualidad del Primer Turno */}
            {punctualityModalOpen && (() => {
                const activeMetrics = card1Data?.metrics || globalStats;
                const punctualityList = (activeMetrics.punctualityItems || []).filter((p: any) => {
                    if (!punctualityModalSearch.trim()) return true;
                    const q = punctualityModalSearch.toLowerCase();
                    const patient = (p.procedureName || '').toLowerCase(); // procedure / patient
                    const doc = (p.surgeonName || '').toLowerCase();
                    const proc = (p.procedureName || '').toLowerCase();
                    const or = (p.orName || '').toLowerCase();
                    return doc.includes(q) || proc.includes(q) || or.includes(q);
                });

                return (
                    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-in fade-in duration-200">
                        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-5xl overflow-hidden flex flex-col max-h-[90vh] border border-slate-100 animate-in zoom-in-95 duration-200">
                            {/* Modal Header */}
                            <div className="px-8 py-5 bg-slate-900 text-white flex justify-between items-center">
                                <div>
                                    <div className="flex items-center gap-2">
                                        <span className="material-symbols-outlined text-emerald-400 text-2xl">schedule</span>
                                        <h3 className="text-xl font-black tracking-tight">Primeros Turnos Quirúrgicos</h3>
                                    </div>
                                    <p className="text-xs text-slate-400 font-medium mt-0.5">
                                        Primeras cirugías programadas por quirófano en días hábiles (lunes a viernes, no guardia) realizadas
                                    </p>
                                </div>
                                <div className="flex items-center gap-3">
                                    <button
                                        onClick={() => exportPunctualityToExcel(punctualityList)}
                                        className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black uppercase tracking-wider rounded-xl flex items-center gap-2 transition-all active:scale-95 shadow-md shadow-emerald-950/20"
                                    >
                                        <Download className="w-3.5 h-3.5" />
                                        <span>Exportar Excel</span>
                                    </button>
                                    <button
                                        onClick={() => {
                                            setPunctualityModalOpen(false);
                                            setPunctualityModalSearch('');
                                        }}
                                        className="p-2 hover:bg-slate-800 rounded-full transition-colors text-slate-400 hover:text-white"
                                    >
                                        <X className="w-5 h-5" />
                                    </button>
                                </div>
                            </div>

                            {/* Summary / Search Banner */}
                            <div className="px-8 py-4 bg-slate-50 border-b border-slate-200 flex flex-col md:flex-row justify-between items-center gap-4">
                                <div className="flex items-center gap-4 text-xs font-bold">
                                    <div className="flex items-center gap-1.5 bg-emerald-100 text-emerald-800 px-3 py-1.5 rounded-lg">
                                        <span className="material-symbols-outlined text-base">check_circle</span>
                                        <span>Puntualidad: {activeMetrics.punctualityRateStr || '0%'}</span>
                                    </div>
                                    <div className="flex items-center gap-1.5 bg-slate-200 text-slate-700 px-3 py-1.5 rounded-lg">
                                        <span className="material-symbols-outlined text-base">timer</span>
                                        <span>Demora Promedio: {activeMetrics.punctualityAvgDelay ?? 0} min</span>
                                    </div>
                                    <span className="text-slate-500 font-medium text-[11px]">
                                        Tolerancia: ≤ {PUNCTUALITY_TOLERANCE_MIN} min
                                    </span>
                                </div>

                                <div className="relative w-full md:w-80">
                                    <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                                    <input
                                        type="text"
                                        placeholder="Buscar quirófano, cirujano o procedimiento..."
                                        value={punctualityModalSearch}
                                        onChange={(e) => setPunctualityModalSearch(e.target.value)}
                                        className="w-full bg-white border border-slate-200 rounded-xl pl-9 pr-4 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 outline-none transition-all"
                                    />
                                    {punctualityModalSearch && (
                                        <button
                                            onClick={() => setPunctualityModalSearch('')}
                                            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                                        >
                                            <X className="w-3.5 h-3.5" />
                                        </button>
                                    )}
                                </div>
                            </div>

                            {/* Modal Table Content */}
                            <div className="overflow-y-auto flex-1 p-0 custom-scrollbar">
                                <table className="w-full text-left border-collapse">
                                    <thead className="sticky top-0 bg-white border-b border-slate-200 shadow-xs z-10">
                                        <tr className="text-[10px] uppercase font-black text-slate-400 tracking-widest">
                                            <th className="px-6 py-3">Fecha</th>
                                            <th className="px-6 py-3">Quirófano</th>
                                            <th className="px-6 py-3">Cirujano</th>
                                            <th className="px-6 py-3">Procedimiento</th>
                                            <th className="px-6 py-3 text-center">Hora Programada</th>
                                            <th className="px-6 py-3 text-center">Hora Real</th>
                                            <th className="px-6 py-3 text-right">Demora</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100">
                                        {punctualityList.map((p: any) => {
                                            const delay = p.delay ?? 0;
                                            const isPunctual = p.isPunctual;
                                            return (
                                                <tr key={p.id} className="hover:bg-slate-50 transition-colors">
                                                    <td className="px-6 py-3.5 text-xs font-mono text-slate-600 whitespace-nowrap">
                                                        {p.date ? format(new Date(p.date + 'T12:00:00'), 'dd/MM/yyyy') : 'N/A'}
                                                    </td>
                                                    <td className="px-6 py-3.5">
                                                        <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-slate-100 text-slate-800 text-xs font-bold">
                                                            {p.orName || 'Sin asignar'}
                                                        </span>
                                                    </td>
                                                    <td className="px-6 py-3.5">
                                                        <p className="font-bold text-slate-800 text-xs">{p.surgeonName || 'Sin Asignar'}</p>
                                                    </td>
                                                    <td className="px-6 py-3.5">
                                                        <p className="text-xs text-slate-700 max-w-xs truncate" title={p.procedureName}>
                                                            {p.procedureName || 'Sin especificar'}
                                                        </p>
                                                    </td>
                                                    <td className="px-6 py-3.5 text-center text-xs font-mono font-medium text-slate-600">
                                                        {p.scheduledTime ? p.scheduledTime.slice(0, 5) : '-'}
                                                    </td>
                                                    <td className="px-6 py-3.5 text-center text-xs font-mono font-bold text-slate-900">
                                                        {p.actualTime ? p.actualTime.slice(0, 5) : '-'}
                                                    </td>
                                                    <td className="px-6 py-3.5 text-right">
                                                        <div className="flex flex-col items-end gap-0.5">
                                                            <span className={`inline-flex px-2 py-0.5 rounded text-[10px] font-black uppercase tracking-wider ${
                                                                isPunctual
                                                                    ? 'bg-emerald-100 text-emerald-700 ring-1 ring-emerald-200'
                                                                    : 'bg-red-100 text-red-700 ring-1 ring-red-200'
                                                            }`}>
                                                                {isPunctual ? 'Puntual' : 'Demorado'} ({delay} min)
                                                            </span>
                                                        </div>
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                        {punctualityList.length === 0 && (
                                            <tr>
                                                <td colSpan={7} className="text-center py-12 text-slate-400 text-xs italic">
                                                    No se encontraron primeros turnos con los criterios seleccionados.
                                                </td>
                                            </tr>
                                        )}
                                    </tbody>
                                </table>
                            </div>

                            {/* Modal Footer */}
                            <div className="px-8 py-4 bg-white border-t border-slate-100 flex justify-between items-center">
                                <span className="text-xs text-slate-500 font-bold">
                                    Mostrando {punctualityList.length} de {(activeMetrics.punctualityItems || []).length} primeros turnos
                                </span>
                                <button
                                    onClick={() => {
                                        setPunctualityModalOpen(false);
                                        setPunctualityModalSearch('');
                                    }}
                                    className="px-6 py-2.5 bg-slate-900 text-white text-xs font-black uppercase tracking-wider rounded-xl hover:bg-slate-800 transition-all active:scale-95 shadow-md"
                                >
                                    Cerrar
                                </button>
                            </div>
                        </div>
                    </div>
                );
            })()}

            {/* Drill-down Modal */}
            {selectedDocDetails && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm">
                    <div className="bg-white rounded-2xl shadow-2xl w-full max-w-4xl overflow-hidden flex flex-col max-h-[85vh] animate-in fade-in zoom-in duration-200">
                        {/* Modal Header */}
                        <div className="px-6 py-4 bg-slate-50 border-b border-slate-200 flex justify-between items-center">
                            <div>
                                <h3 className="text-xl font-black text-slate-900">{selectedDocDetails.doctor}</h3>
                                <p className="text-xs text-slate-500 font-bold uppercase tracking-tighter">Desglose de Cirugías en el Periodo</p>
                            </div>
                            <button
                                onClick={() => setSelectedDocDetails(null)}
                                className="p-2 hover:bg-slate-200 rounded-full transition-colors text-slate-400 hover:text-slate-900"
                            >
                                <span className="material-symbols-outlined">close</span>
                            </button>
                        </div>

                        {/* Modal Content */}
                        <div className="overflow-y-auto flex-1 p-0">
                            <table className="w-full text-left border-collapse">
                                <thead className="sticky top-0 bg-white border-b border-slate-200 shadow-sm z-10">
                                    <tr className="text-[10px] uppercase font-black text-slate-400 tracking-widest">
                                        <th className="px-6 py-3">Fecha</th>
                                        <th className="px-6 py-3">Paciente</th>
                                        <th className="px-6 py-3">Procedimiento</th>
                                        <th className="px-6 py-3 text-right">Estado</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100">
                                    {selectedDocDetails.surgeries.map((s: any) => (
                                        <tr key={s.id} className="hover:bg-slate-50 transition-colors">
                                            <td className="px-6 py-4 text-sm font-mono text-slate-500">
                                                {s.surgery_date ? new Date(s.surgery_date).toLocaleDateString('es-AR') : 'N/A'}
                                            </td>
                                            <td className="px-6 py-4 font-bold text-slate-900">
                                                {s.patients?.full_name || 'Desconocido'}
                                            </td>
                                            <td className="px-6 py-4 text-sm text-slate-600 truncate max-w-xs">
                                                {s.procedure_name || 'Sin especificar'}
                                            </td>
                                            <td className="px-6 py-4 text-right">
                                                <span className={`inline-flex px-2 py-1 rounded text-[10px] font-black uppercase tracking-tighter ${s.status === 'completed' ? 'bg-emerald-100 text-emerald-700' :
                                                    s.status === 'suspended' ? 'bg-red-100 text-red-700' :
                                                        'bg-blue-100 text-blue-700'
                                                    }`}>
                                                    {s.status === 'completed' ? 'Realizada' :
                                                        s.status === 'suspended' ? 'Suspendida' :
                                                            s.status === 'scheduled' ? 'Programada' : 'Pendiente'}
                                                </span>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>

                        {/* Modal Footer */}
                        <div className="px-8 py-6 bg-white border-t border-slate-100 flex justify-between items-center">
                            <div className="flex items-center gap-2 text-slate-400">
                                <Search className="w-4 h-4" />
                                <span className="text-xs font-bold uppercase tracking-wider">Total: {selectedDocDetails.surgeries.length} registros</span>
                            </div>
                            <button
                                onClick={() => setSelectedDocDetails(null)}
                                className="px-8 py-3 bg-slate-900 text-white text-xs font-black uppercase tracking-widest rounded-xl hover:bg-slate-800 transition-all shadow-xl shadow-slate-900/10 active:scale-95 border border-slate-900"
                            >
                                Cerrar Ventana
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Procedure Intelligence Drill-down (Casuística + Predictiva v3.3.1) */}
            {selectedProcedureDetails && (
                <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-950/90 backdrop-blur-xl animate-in fade-in duration-300">
                    <div className="bg-white border border-slate-200 rounded-[3rem] shadow-[0_40px_100px_rgba(0,0,0,0.25)] w-full max-w-4xl overflow-hidden flex flex-col max-h-[90vh] animate-in slide-in-from-bottom-10 zoom-in-95 duration-500">
                        
                        {/* Header Premium Adaptativo */}
                        <div className={`px-10 py-10 border-b border-slate-100 relative overflow-hidden ${selectedProcedureDetails.doctors[0]?.avg ? 'bg-indigo-50/30' : 'bg-emerald-50/30'}`}>
                            {/* Decorative Icon in Background */}
                            <div className="absolute top-0 right-0 p-8 opacity-[0.03]">
                                {selectedProcedureDetails.doctors[0]?.avg ? (
                                    <Zap className="w-48 h-48 text-indigo-600" />
                                ) : (
                                    <Activity className="w-48 h-48 text-emerald-600" />
                                )}
                            </div>

                            <div className="relative z-10 flex justify-between items-start">
                                <div className="max-w-[85%]">
                                    <div className="flex items-center gap-3 mb-4">
                                        <span className={`text-[10px] px-3 py-1 rounded-full font-black uppercase tracking-[0.2em] shadow-sm ${
                                            selectedProcedureDetails.doctors[0]?.avg 
                                                ? 'bg-indigo-600 text-white' 
                                                : 'bg-emerald-600 text-white'
                                        }`}>
                                            {selectedProcedureDetails.doctors[0]?.avg ? 'Análisis de Eficiencia' : 'Análisis de Casuística'}
                                        </span>
                                        <span className="text-[10px] text-slate-500 font-black uppercase tracking-widest bg-white border border-slate-200 px-3 py-1 rounded-full">
                                            Código: {selectedProcedureDetails.code}
                                        </span>
                                        {selectedProcedureDetails.doctors[0]?.avg !== undefined && (
                                            (() => {
                                             const doctorsList = selectedProcedureDetails.doctors || [];
                                             const totalSurgeries = doctorsList.reduce((acc: any, d: any) => acc + d.count, 0);
                                             const generalAvg = totalSurgeries > 0
                                                 ? Math.round(doctorsList.reduce((acc: any, d: any) => acc + ((d.avg || 0) * d.count), 0) / totalSurgeries)
                                                 : 0;
                                             return (
                                                 <span className="text-[10px] text-amber-600 font-black uppercase tracking-widest bg-amber-50 border border-amber-200 px-3 py-1 rounded-full shadow-sm">
                                                     Tiempo Promedio General: {generalAvg} min
                                                 </span>
                                             );
                                         })()
                                        )}
                                    </div>
                                    <h3 className="text-3xl font-black text-slate-900 uppercase tracking-tighter leading-none mb-3">
                                        {selectedProcedureDetails.name}
                                    </h3>
                                    <p className="text-slate-500 text-sm font-medium leading-relaxed max-w-2xl">
                                        {selectedProcedureDetails.doctors[0]?.avg 
                                            ? 'Visualización profunda de desvíos de tiempo y precisión en la agenda por cada profesional especialista.' 
                                            : 'Distribución histórica de volumen y frecuencia de ejecución unificada entre todos los nomencladores.'}
                                    </p>
                                </div>
                                <button
                                    onClick={() => setSelectedProcedureDetails(null)}
                                    className="p-4 bg-white hover:bg-slate-50 rounded-2xl transition-all text-slate-400 hover:text-slate-900 border border-slate-200 shadow-sm active:scale-90"
                                >
                                    <X className="w-6 h-6" />
                                </button>
                            </div>
                        </div>

                        {/* Content */}
                        <div className="overflow-y-auto flex-1 p-10 custom-scrollbar bg-white">
                            <div className="grid grid-cols-1 lg:grid-cols-12 gap-12">
                                
                                {/* Left Column: Intelligence Panel */}
                                <div className="lg:col-span-4 space-y-8">
                                    <div>
                                        <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-[0.25em] mb-4 flex items-center gap-2">
                                            <Database className="w-4 h-4 text-slate-400" />
                                            Mapeo Maestro
                                        </h4>
                                        <div className="flex flex-wrap gap-2">
                                            {selectedProcedureDetails.relatedCodes?.map((code: string, i: number) => (
                                                <span key={i} className="px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-slate-600 text-[10px] font-mono font-bold hover:border-slate-400 transition-colors">
                                                    {code}
                                                </span>
                                            ))}
                                        </div>
                                    </div>

                                    <div className={`p-6 rounded-[2rem] border ${
                                        selectedProcedureDetails.doctors[0]?.avg 
                                            ? 'bg-indigo-50 border-indigo-100' 
                                            : 'bg-emerald-50 border-emerald-100'
                                    }`}>
                                        <h4 className={`text-[10px] font-black uppercase tracking-[0.2em] mb-2 ${
                                            selectedProcedureDetails.doctors[0]?.avg ? 'text-indigo-600' : 'text-emerald-600'
                                        }`}>Diagnóstico Sugerido</h4>
                                        <p className="text-xs text-slate-600 leading-relaxed font-medium">
                                            {selectedProcedureDetails.doctors[0]?.avg 
                                                ? 'Se recomienda ajustar el tiempo base en la agenda para evitar retrasos acumulativos en el quirófano.' 
                                                : 'Este procedimiento presenta una alta recurrencia, lo que justifica la estandarización de kits de materiales.'}
                                        </p>
                                    </div>
                                </div>

                                {/* Right Column: Ranking de Profesionales */}
                                <div className="lg:col-span-8">
                                    <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-[0.25em] mb-8 flex justify-between items-center">
                                        <span className="flex items-center gap-2">
                                            <Users className="w-4 h-4" />
                                            Distribución por Médico
                                        </span>
                                        <span className="text-[9px] bg-slate-100 px-2 py-0.5 rounded text-slate-500">Muestra Histórica</span>
                                    </h4>

                                    <div className="space-y-4">
                                        {selectedProcedureDetails.doctors.map((doc: any, idx: number) => {
                                            const maxValue = selectedProcedureDetails.doctors[0].avg || selectedProcedureDetails.doctors[0].count;
                                            const currentValue = doc.avg || doc.count;
                                            const percentage = (currentValue / maxValue) * 100;

                                            return (
                                                <div key={idx} className="group bg-slate-50 hover:bg-white border border-transparent hover:border-slate-200 rounded-3xl p-6 transition-all hover:shadow-xl hover:shadow-slate-200/50">
                                                    <div className="flex justify-between items-center mb-4">
                                                        <div className="flex items-center gap-4">
                                                            <div className={`size-12 rounded-2xl flex items-center justify-center font-black transition-all shadow-inner ${
                                                                selectedProcedureDetails.doctors[0]?.avg 
                                                                    ? 'bg-indigo-100 text-indigo-600 group-hover:bg-indigo-600 group-hover:text-white' 
                                                                    : 'bg-emerald-100 text-emerald-600 group-hover:bg-emerald-600 group-hover:text-white'
                                                            }`}>
                                                                {doc.name.charAt(0)}
                                                            </div>
                                                            <div>
                                                                <p className="font-black text-slate-900 uppercase text-sm tracking-tight">{doc.name}</p>
                                                                <p className="text-[10px] text-slate-400 font-black uppercase tracking-widest">
                                                                    {doc.count} Intervenciones Registradas
                                                                </p>
                                                            </div>
                                                        </div>
                                                        <div className="text-right">
                                                             <div className="flex items-baseline justify-end gap-1">
                                                                 <p className="text-2xl font-black text-slate-900 leading-none">
                                                                     {currentValue}
                                                                 </p>
                                                                 <p className={`text-[10px] font-black uppercase ${
                                                                     selectedProcedureDetails.doctors[0]?.avg ? 'text-indigo-600' : 'text-emerald-600'
                                                                 }`}>
                                                                     min
                                                                 </p>
                                                             </div>
                                                         </div>
                                                    </div>
                                                    
                                                    {/* Progresión Visual Premium */}
                                                    <div className="h-2 w-full bg-slate-200/50 rounded-full overflow-hidden">
                                                        <div 
                                                            className={`h-full rounded-full transition-all duration-1000 ease-out shadow-sm ${
                                                                selectedProcedureDetails.doctors[0]?.avg ? 'bg-indigo-500' : 'bg-emerald-500'
                                                            }`}
                                                            style={{ width: `${percentage}%` }}
                                                        ></div>
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>
                            </div>
                        </div>

                        {/* Footer Unificado */}
                        <div className={`px-10 py-8 border-t border-slate-100 flex justify-between items-center ${
                            selectedProcedureDetails.doctors[0]?.avg ? 'bg-indigo-600' : 'bg-emerald-600'
                        }`}>
                            <div className="flex items-center gap-4">
                                <div className="size-12 bg-white/20 rounded-2xl flex items-center justify-center text-white backdrop-blur-md">
                                    <TrendingUp className="w-6 h-6" />
                                </div>
                                <div>
                                    <p className="text-[10px] font-black uppercase tracking-widest text-white/70">Resumen Ejecutivo</p>
                                    <p className="text-sm font-bold text-white">
                                        Total de {selectedProcedureDetails.doctors.reduce((acc: any, d: any) => acc + d.count, 0)} cirugías analizadas.
                                    </p>
                                </div>
                            </div>
                            <button
                                onClick={() => setSelectedProcedureDetails(null)}
                                className="px-10 py-4 bg-white text-slate-900 text-[10px] font-black uppercase tracking-[0.2em] rounded-2xl hover:bg-slate-50 transition-all shadow-2xl shadow-black/20 active:scale-95"
                            >
                                Cerrar Análisis
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Referral Drill-down Modal */}
            {selectedReferralGroup && (
                <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm">
                    <div className="bg-white rounded-2xl shadow-2xl w-full max-w-5xl overflow-hidden flex flex-col max-h-[85vh] animate-in fade-in zoom-in duration-200">
                        {/* Modal Header */}
                        <div className="px-6 py-5 bg-slate-50 border-b border-slate-200 flex justify-between items-center">
                            <div className="flex items-center gap-4">
                                <div className="p-3 bg-indigo-50 rounded-xl text-indigo-600">
                                    <Users className="w-6 h-6" />
                                </div>
                                <div>
                                    <h3 className="text-xl font-black text-slate-900 tracking-tight">{selectedReferralGroup.title}</h3>
                                    <div className="flex items-center gap-2 mt-0.5">
                                        <span className="text-[10px] text-slate-400 font-black uppercase tracking-widest">{selectedReferrerId ? 'Paciente Derivado a' : referralSummaryMode === 'Referring' ? 'Origen de Derivación' : 'Destino de Derivación'}</span>
                                        <span className="w-1 h-1 rounded-full bg-slate-300"></span>
                                        <span className="text-[10px] text-indigo-600 font-bold uppercase">{selectedReferralGroup.surgeries.length} {selectedReferralGroup.surgeries.length === 1 ? 'Cirugía' : 'Cirugías'} Registradas</span>
                                    </div>
                                </div>
                            </div>
                            <button
                                onClick={() => setSelectedReferralGroup(null)}
                                className="p-2.5 hover:bg-slate-200 rounded-full transition-all text-slate-400 hover:text-slate-900 active:scale-95 translate-x-2"
                            >
                                <span className="material-symbols-outlined">close</span>
                            </button>
                        </div>

                        {/* Modal Content */}
                        <div className="overflow-y-auto flex-1 p-0">
                            <table className="w-full text-left border-collapse">
                                <thead className="sticky top-0 bg-white/95 backdrop-blur-md border-b border-slate-200 shadow-sm z-10">
                                    <tr className="text-[10px] uppercase font-black text-slate-400 tracking-[0.2em]">
                                        <th className="px-8 py-4">Fecha</th>
                                        <th className="px-8 py-4">Paciente</th>
                                        <th className="px-8 py-4">Procedimiento</th>
                                        <th className="px-8 py-4">{referralSummaryMode === 'Referring' || selectedReferrerId ? 'Cirujano' : 'Derivante'}</th>
                                        <th className="px-8 py-4 text-right">Estado</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100">
                                    {selectedReferralGroup.surgeries.map((s: any) => (
                                        <tr key={s.id} className="hover:bg-slate-50 transition-colors group/row">
                                            <td className="px-8 py-4 text-xs font-mono text-slate-500 group-hover/row:text-slate-900 transition-colors">
                                                {s.surgery_date ? format(new Date(s.surgery_date + 'T12:00:00'), 'dd/MM/yyyy') : 'N/A'}
                                            </td>
                                            <td className="px-8 py-4">
                                                <div className="font-bold text-slate-900 text-sm">{s.patients?.full_name || 'Desconocido'}</div>
                                                {s.id && <div className="text-[10px] text-slate-400 font-medium">#{s.id.slice(0, 8)}</div>}
                                            </td>
                                            <td className="px-8 py-4">
                                                <div className="text-xs text-slate-700 font-medium max-w-xs truncate" title={s.procedure_name}>
                                                    {s.procedure_name || 'Sin especificar'}
                                                </div>
                                            </td>
                                            <td className="px-8 py-4 text-xs font-bold text-slate-600">
                                                {referralSummaryMode === 'Referring' || selectedReferrerId
                                                    ? (s.doctors?.full_name || 'N/A')
                                                    : (s.referring_doctor?.full_name || 'N/A')}
                                            </td>
                                            <td className="px-8 py-4 text-right">
                                                <span className={`inline-flex px-2.5 py-1 rounded-lg text-[9px] font-black uppercase tracking-tighter shadow-sm ${s.status === 'completed' ? 'bg-emerald-100 text-emerald-700 ring-1 ring-emerald-200' :
                                                        s.status === 'suspended' ? 'bg-red-100 text-red-700 ring-1 ring-red-200' :
                                                            'bg-blue-100 text-blue-700 ring-1 ring-blue-200'
                                                    }`}>
                                                    {s.status === 'completed' ? 'Realizada' : s.status === 'suspended' ? 'Suspendida' : 'Programada'}
                                                </span>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>

                        {/* Footer */}
                        <div className="px-8 py-4 bg-slate-50 border-t border-slate-200 flex justify-end">
                            <p className="text-[10px] text-slate-400 font-medium italic underline decoration-slate-200 underline-offset-4">Visualizando únicamente derivaciones genuinas (no auto-derivaciones).</p>
                        </div>
                    </div>
                </div>
            )}

            {/* Global Procedures Explorer Modal (Ranking & Averages) */}
            {showAllProceduresModal && (
                <div className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-slate-950/40 backdrop-blur-md animate-in fade-in duration-300">
                    <div className="bg-[#F8FAFC] border border-white/40 rounded-[2.5rem] shadow-[0_32px_64px_-12px_rgba(0,0,0,0.14)] w-full max-w-5xl overflow-hidden flex flex-col max-h-[90vh] animate-in slide-in-from-bottom-8 zoom-in-95 duration-500">
                        {/* Header Modernizado */}
                        <div className="px-12 py-10 bg-white/50 backdrop-blur-sm border-b border-slate-200/60 flex flex-col md:flex-row justify-between items-start md:items-center gap-6">
                            <div>
                                <div className="flex items-center gap-4 mb-2">
                                    <div className="p-3 bg-gradient-to-br from-indigo-500 to-indigo-700 rounded-2xl text-white shadow-xl shadow-indigo-200/50">
                                        <BrainCircuit className="w-6 h-6" />
                                    </div>
                                    <div>
                                        <h3 className="text-2xl font-black text-slate-900 uppercase tracking-tighter leading-tight">Explorador de Procedimientos</h3>
                                        <div className="flex items-center gap-2 mt-1">
                                            <span className="flex h-2 w-2 rounded-full bg-emerald-500 animate-pulse"></span>
                                            <p className="text-slate-500 text-[10px] font-black uppercase tracking-widest opacity-70">Inteligencia Predictiva v3.5.5</p>
                                        </div>
                                    </div>
                                </div>
                            </div>
                            
                            <div className="flex items-center gap-4 w-full md:w-auto">
                                <div className="relative flex-1 md:w-80 group">
                                    <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 group-focus-within:text-indigo-500 transition-colors" />
                                    <input 
                                        type="text" 
                                        placeholder="Buscar por nombre o código..."
                                        value={procedureSearchQuery}
                                        onChange={(e) => setProcedureSearchQuery(e.target.value)}
                                        className="w-full bg-white border border-slate-200 rounded-2xl pl-12 pr-4 py-4 text-sm text-slate-900 font-bold focus:ring-4 focus:ring-indigo-500/10 focus:border-indigo-500 outline-none transition-all shadow-sm group-hover:shadow-md"
                                    />
                                </div>
                                <button
                                    onClick={() => {
                                        setShowAllProceduresModal(false);
                                        setDrillDownProcedure(null);
                                    }}
                                    className="p-4 hover:bg-white hover:shadow-lg rounded-2xl transition-all text-slate-400 hover:text-rose-500 active:scale-90 border border-transparent hover:border-rose-100"
                                >
                                    <X className="w-6 h-6" />
                                </button>
                            </div>
                        </div>

                        {/* Contenido Principal con Drill-Down */}
                        <div className="relative flex-1 overflow-hidden min-h-0 bg-[#F8FAFC] flex flex-col">
                            <div className={`flex-1 overflow-y-auto custom-scrollbar p-12 transition-all duration-500 ${drillDownProcedure ? 'opacity-0 -translate-x-20 pointer-events-none' : 'opacity-100 translate-x-0'}`}>
                                <div className="grid grid-cols-1 gap-6 pb-10">
                                    {(() => {
                                        const filtered = (predictiveStats.allDeviations || [])
                                            .filter((p: any) => {
                                                const query = procedureSearchQuery.toLowerCase();
                                                const name = (p.name || '').toLowerCase();
                                                const code = (p.code || '').toLowerCase();
                                                return name.includes(query) || code.includes(query);
                                            });

                                        if (filtered.length === 0) {
                                            return (
                                                <div className="py-24 flex flex-col items-center justify-center text-slate-400 bg-white rounded-[3rem] border-2 border-dashed border-slate-200">
                                                    <div className="p-6 bg-slate-50 rounded-full mb-6">
                                                        <Search className="w-12 h-12 opacity-20" />
                                                    </div>
                                                    <p className="font-black uppercase tracking-[0.2em] text-sm text-slate-600">No hay coincidencias</p>
                                                    <p className="text-[10px] font-bold uppercase tracking-tight text-slate-400 mt-2 max-w-[250px] text-center leading-relaxed">
                                                        Asegúrate de que existan cirugías completadas con nomenclador en este periodo.
                                                    </p>
                                                </div>
                                            );
                                        }

                                        return filtered.map((p: any, idx: number) => (
                                            <div 
                                                key={idx}
                                                onClick={() => setDrillDownProcedure(p)}
                                                className="group relative flex flex-col md:flex-row md:items-center justify-between p-8 bg-white border border-slate-100 hover:border-indigo-500/30 rounded-[2.5rem] transition-all cursor-pointer hover:shadow-[0_20px_50px_-12px_rgba(79,70,229,0.1)] active:scale-[0.99]"
                                            >
                                                <div className="flex items-center gap-8 mb-6 md:mb-0 overflow-hidden">
                                                    <div className="shrink-0 size-16 rounded-[1.5rem] bg-slate-50 border border-slate-100 flex flex-col items-center justify-center shadow-sm group-hover:bg-indigo-600 group-hover:border-indigo-600 transition-all duration-300">
                                                        <span className="text-[10px] font-black text-slate-400 group-hover:text-white/70 uppercase tracking-tighter">POS</span>
                                                        <span className="text-2xl font-black text-slate-900 group-hover:text-white leading-none">{idx + 1}</span>
                                                    </div>
                                                    <div className="min-w-0 flex-1">
                                                        <div className="flex items-center gap-3 mb-2">
                                                            <span className="shrink-0 text-[10px] bg-slate-100 text-slate-500 px-3 py-1 rounded-full font-mono font-bold uppercase border border-slate-200/50">#{p.code || 'N/A'}</span>
                                                            <span className={`shrink-0 text-[10px] px-3 py-1 rounded-full font-bold uppercase tracking-tighter ${(p.avg || 0) > 15 ? 'bg-rose-50 text-rose-500 border border-rose-100' : 'bg-emerald-50 text-emerald-500 border border-emerald-100'}`}>
                                                                {(p.avg || 0) > 0 ? 'CRÍTICO' : 'OPTIMIZADO'}
                                                            </span>
                                                        </div>
                                                        <h4 className="text-base font-black text-slate-900 uppercase tracking-tight group-hover:text-indigo-600 transition-colors line-clamp-2 leading-snug pr-4">
                                                            {p.name || 'Sin nombre'}
                                                        </h4>
                                                        <div className="flex items-center gap-4 mt-3">
                                                            <p className="text-[10px] text-slate-400 font-black uppercase tracking-widest flex items-center gap-2">
                                                                <Users className="w-3.5 h-3.5" />
                                                                {p.count} Casos
                                                            </p>
                                                            <span className="w-1.5 h-1.5 rounded-full bg-slate-200"></span>
                                                            <p className="text-[10px] text-slate-400 font-black uppercase tracking-widest flex items-center gap-2">
                                                                <Clock className="w-3.5 h-3.5" />
                                                                Promedio {p.avg_total_time || 'N/A'} min
                                                            </p>
                                                        </div>
                                                    </div>
                                                </div>

                                                <div className="flex items-center gap-8 shrink-0">
                                                    <div className="text-right">
                                                        <p className="text-[10px] text-slate-400 font-black uppercase tracking-widest mb-1.5 opacity-60">Firma Predictiva</p>
                                                        <div className="flex items-center gap-3 justify-end">
                                                            <span className={`text-3xl font-black font-mono tracking-tighter leading-none ${(p.avg || 0) > 0 ? 'text-rose-500' : (p.avg || 0) < 0 ? 'text-emerald-500' : 'text-slate-400'}`}>
                                                                {(p.avg || 0) > 0 ? `+${p.avg}` : p.avg}m
                                                            </span>
                                                            <div className={`p-2 rounded-xl transition-all group-hover:scale-110 ${(p.avg || 0) > 15 ? 'bg-rose-50 text-rose-500 shadow-sm shadow-rose-100' : 'bg-emerald-50 text-emerald-500 shadow-sm shadow-emerald-100'}`}>
                                                                {(p.avg || 0) > 15 ? <TrendingUp className="w-5 h-5" /> : <TrendingUp className="w-5 h-5 rotate-180" />}
                                                            </div>
                                                        </div>
                                                    </div>
                                                    <div className="size-14 rounded-2xl bg-[#F8FAFC] border border-slate-100 flex items-center justify-center text-slate-300 group-hover:text-indigo-600 group-hover:bg-indigo-50 group-hover:border-indigo-100 transition-all shadow-inner">
                                                        <ArrowRight className="w-6 h-6" />
                                                    </div>
                                                </div>
                                            </div>
                                        ));
                                    })()}
                                </div>
                            </div>

                            {/* Detalle de Casos (Drill-Down Panel) */}
                            <div className={`absolute inset-0 bg-[#F8FAFC] z-20 transition-all duration-500 flex flex-col ${drillDownProcedure ? 'translate-x-0 opacity-100' : 'translate-x-full opacity-0'}`}>
                                <div className="px-12 py-8 bg-white border-b border-slate-200 flex justify-between items-center">
                                    <div className="flex items-center gap-6">
                                        <button 
                                            onClick={() => setDrillDownProcedure(null)}
                                            className="p-3 bg-slate-50 hover:bg-slate-100 rounded-2xl text-slate-600 transition-all active:scale-90"
                                        >
                                            <ChevronLeft className="w-6 h-6" />
                                        </button>
                                        <div>
                                            <h4 className="text-lg font-black text-slate-900 uppercase tracking-tighter line-clamp-1 max-w-[600px]">
                                                {drillDownProcedure?.name}
                                            </h4>
                                            <p className="text-[10px] text-slate-400 font-black uppercase tracking-widest mt-1">Desglose de {drillDownProcedure?.count} casos analizados</p>
                                        </div>
                                    </div>
                                    <div className="flex items-center gap-3">
                                        <div className="px-4 py-2 bg-indigo-50 rounded-xl border border-indigo-100">
                                            <p className="text-[10px] text-indigo-400 font-black uppercase tracking-widest text-center mb-0.5 leading-none">Promedio</p>
                                            <p className="text-xl font-black text-indigo-600 text-center leading-none font-mono">{drillDownProcedure?.avg_total_time}m</p>
                                        </div>
                                    </div>
                                </div>

                                <div className="flex-1 overflow-y-auto p-12 custom-scrollbar">
                                    <div className="bg-white rounded-[2.5rem] border border-slate-200/60 shadow-sm overflow-hidden">
                                        <table className="w-full text-left border-collapse">
                                            <thead>
                                                <tr className="bg-slate-50/80">
                                                    <th className="px-8 py-6 text-[10px] font-black text-slate-500 uppercase tracking-widest">Paciente / Médico</th>
                                                    <th className="px-8 py-6 text-[10px] font-black text-slate-500 uppercase tracking-widest">Fecha</th>
                                                    <th className="px-8 py-6 text-[10px] font-black text-slate-500 uppercase tracking-widest text-center">Duración Real</th>
                                                    <th className="px-8 py-6 text-[10px] font-black text-slate-500 uppercase tracking-widest text-right">Desvío</th>
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y divide-slate-100">
                                                {drillDownProcedure?.surgeries?.map((s: any, i: number) => (
                                                    <tr key={i} className="hover:bg-slate-50/50 transition-colors">
                                                        <td className="px-8 py-6">
                                                            <p className="text-sm font-black text-slate-900 uppercase tracking-tight">{s.patient_name}</p>
                                                            <div className="flex items-center gap-2 mt-1">
                                                                <Stethoscope className="w-3 h-3 text-slate-400" />
                                                                <p className="text-[10px] text-slate-500 font-bold uppercase">{s.doctor_name}</p>
                                                            </div>
                                                        </td>
                                                        <td className="px-8 py-6">
                                                            <p className="text-xs font-bold text-slate-600">{format(new Date(s.date + 'T12:00:00'), 'dd/MM/yyyy')}</p>
                                                        </td>
                                                        <td className="px-8 py-6 text-center">
                                                            <div className="flex flex-col items-center">
                                                                <span className="text-sm font-black text-slate-900 font-mono">{s.actual_duration}m</span>
                                                                <span className="text-[9px] text-slate-400 font-bold uppercase">Est: {s.estimated_duration}m</span>
                                                            </div>
                                                        </td>
                                                        <td className="px-8 py-6 text-right">
                                                            <span className={`text-sm font-black font-mono ${s.deviation > 0 ? 'text-rose-500' : 'text-emerald-500'}`}>
                                                                {s.deviation > 0 ? `+${s.deviation}` : s.deviation}m
                                                            </span>
                                                        </td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    </div>
                                </div>
                            </div>
                        </div>

                        {/* Footer Modernizado */}
                        <div className="px-12 py-8 bg-white border-t border-slate-100 flex justify-between items-center">
                            <div className="flex items-center gap-4">
                                <div className="p-2 bg-indigo-50 rounded-lg">
                                    <Info className="w-4 h-4 text-indigo-500" />
                                </div>
                                <p className="text-[9px] font-black uppercase tracking-[0.15em] text-slate-400 max-w-xs leading-relaxed">
                                    {drillDownProcedure 
                                        ? "Listado completo de intervenciones que conforman la estadística predictiva de este nomenclador."
                                        : "Haz clic en cualquier procedimiento para ver el listado detallado de cirugías analizadas."}
                                </p>
                            </div>
                            <div className="flex items-center gap-4">
                                {drillDownProcedure && (
                                    <button
                                        onClick={() => setDrillDownProcedure(null)}
                                        className="px-8 py-4 bg-slate-100 text-slate-600 text-[10px] font-black uppercase tracking-[0.2em] rounded-2xl hover:bg-slate-200 transition-all active:scale-95"
                                    >
                                        Volver al Ranking
                                    </button>
                                )}
                                <button
                                    onClick={() => {
                                        setShowAllProceduresModal(false);
                                        setDrillDownProcedure(null);
                                    }}
                                    className="px-10 py-4 bg-indigo-600 text-white text-[10px] font-black uppercase tracking-[0.2em] rounded-2xl hover:bg-indigo-700 transition-all shadow-xl shadow-indigo-200 active:scale-95"
                                >
                                    Cerrar Explorador
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default ResultsDashboard;