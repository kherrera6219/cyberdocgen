import { describe, it, expect, vi, beforeEach } from 'vitest';
import { qualityScoringService } from '../../server/services/qualityScoring';
import { getAnthropicClient, getOpenAIClient } from '../../server/services/aiClients';

// Mocks
vi.mock('../../server/services/aiClients', () => ({
  getAnthropicClient: vi.fn(),
  getOpenAIClient: vi.fn(),
}));
vi.mock('../../server/utils/logger');

describe('QualityScoringService', () => {
    const mockAnthropic = { messages: { create: vi.fn() } };
    const mockOpenAI = { chat: { completions: { create: vi.fn() } } };

    beforeEach(() => {
        vi.clearAllMocks();
        (getAnthropicClient as any).mockReturnValue(mockAnthropic);
        (getOpenAIClient as any).mockReturnValue(mockOpenAI);
    });

    describe('analyzeDocumentQuality', () => {
        it('analyzes quality and checks Anthropic call', async () => {
             const mockResult = {
                 overallScore: 85,
                 grade: 'B',
                 metrics: [],
                 strengths: [],
                 weaknesses: [],
                 recommendations: [],
                 benchmarkComparison: { industryAverage: 70 }
             };
             
             mockAnthropic.messages.create.mockResolvedValue({
                content: [{ type: 'text', text: JSON.stringify(mockResult) }]
            });

            const result = await qualityScoringService.analyzeDocumentQuality('content', 'Title', 'ISO27001', 'Policy');
            
            expect(result.overallScore).toBe(85);
            expect(result.grade).toBe('B');
            expect(mockAnthropic.messages.create).toHaveBeenCalled();
        });

        it('handles parsing errors gracefully', async () => {
             mockAnthropic.messages.create.mockResolvedValue({
                content: [{ type: 'text', text: 'Analysis score 95' }]
            });

            const result = await qualityScoringService.analyzeDocumentQuality('content', 'Title', 'ISO27001', 'Policy');
            
            expect(result.overallScore).toBe(95);
            expect(result.grade).toBe('A');
        });
    });

    describe('analyzeContentStructure', () => {
         it('analyzes structure using OpenAI', async () => {
            const mockAnalysis = {
                clarity: 80,
                completeness: 90
            };
            mockOpenAI.chat.completions.create.mockResolvedValue({
                choices: [{ message: { content: JSON.stringify(mockAnalysis) } }]
            });

            const result = await qualityScoringService.analyzeContentStructure('content');
            expect(result.clarity).toBe(80);
         });

         it('returns defaults on error', async () => {
             mockOpenAI.chat.completions.create.mockRejectedValue(new Error('Fail'));
             const result = await qualityScoringService.analyzeContentStructure('content');
             expect(result.clarity).toBe(70); // Default fallback
         });
    });

    describe('checkFrameworkAlignment', () => {
        it('checks alignment', async () => {
            const mockAlignment = {
                alignmentScore: 80,
                coveredRequirements: ['req1'],
                missingRequirements: ['req2']
            };
             mockAnthropic.messages.create.mockResolvedValue({
                content: [{ type: 'text', text: JSON.stringify(mockAlignment) }]
            });

            const result = await qualityScoringService.checkFrameworkAlignment('content', 'ISO', 'Policy');
            expect(result.alignmentScore).toBe(80);
        });
    });

    describe('benchmarkDocument', () => {
        it('calculates deterministic industry benchmarks', async () => {
             const first = await qualityScoringService.benchmarkDocument(90, 'ISO', 'Tech', 'Policy');
             const second = await qualityScoringService.benchmarkDocument(90, 'ISO', 'Tech', 'Policy');

             expect(first).toEqual(second);
             expect(first.industryAverage).toBe(75);
             expect(first.topQuartile).toBe(90);
             expect(first.bottomQuartile).toBe(55);
             expect(first.percentile).toBe(85);
             expect(first.comparison).toBe('Excellent - performing in top quartile');
             expect(first.improvementPotential).toBe(0);
        });
    });
    
    describe('trackQualityTrends', () => {
        it('identifies improving trend', async () => {
             const result = await qualityScoringService.trackQualityTrends('id', 80, [
                 { date: new Date(), score: 70 },
                 { date: new Date(), score: 75 }
             ]);
             // Change is (75-70)=5. Avg change 5. 5 > 2 -> improving.
             
             expect(result.trend).toBe('improving');
        });
        
        it('handles insufficient data', async () => {
             const result = await qualityScoringService.trackQualityTrends('id', 80, [
                 { date: new Date(), score: 70 }
             ]);
             expect(result.trend).toBe('stable');
             expect(result.insights[0]).toContain('Insufficient');
        });
    });
});
