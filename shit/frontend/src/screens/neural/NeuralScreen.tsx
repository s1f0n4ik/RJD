import { Navigate, useParams } from 'react-router-dom';
import { navFor, useRole } from '../../app/role';
import { JournalSection } from '../../features/neural/components/journal/JournalSection';
import { ConfigsScreen } from './ConfigsScreen';
import { InferenceScreen } from './InferenceScreen';
import { VideoStreamsScreen } from './VideoStreamsScreen';
import { NEURAL_SECTIONS, isNeuralSection } from './sections';
import './neural.css';

/** Корень раздела «Техническое зрение» на /neural/<подраздел>. Нейросети общие для профиля;
 *  устройство выбирается при создании видеопотока и слота и видно на их карточках */
export default function NeuralScreen() {
    const { section = '' } = useParams();
    const role = useRole();

    // Первый доступный роли подраздел: у наблюдателя это журнал
    if (!isNeuralSection(section)) {
        const first = navFor(role).find(i => i.to === '/neural')?.sub?.[0]?.to ?? `/neural/${NEURAL_SECTIONS[0].id}`;
        return <Navigate to={first} replace />;
    }

    return (
        <section className="screen nv-screen">
            {section === 'journal' && <JournalSection />}
            {section === 'configs' && <ConfigsScreen />}
            {section === 'streams' && <VideoStreamsScreen />}
            {section === 'inference' && <InferenceScreen />}
        </section>
    );
}
