import { agentReducer, initialState } from "../../src/store/agentSlice";
import type { ActionType, AgentState } from "../../src/store/agentSlice";

describe("agentSlice Reducer", () => {
    it("should return the initial state", () => {
        expect(agentReducer(undefined, {} as ActionType)).toEqual(initialState);
    });

    it("should handle INIT_PIPELINE", () => {
        const state = agentReducer(initialState, { type: 'INIT_PIPELINE', payload: { taskId: "123" } });
        expect(state.status).toBe('idle');
        expect(state.currentTaskId).toBe("123");
        expect(state.logs.length).toBe(1);
    });

    it("should throw StateTransitionException if INIT_PIPELINE called when not idle or error", () => {
        const extractingState: AgentState = { ...initialState, status: 'extracting' };
        expect(() => {
            agentReducer(extractingState, { type: 'INIT_PIPELINE', payload: { taskId: "123" } });
        }).toThrow(/StateTransitionException/);
    });

    it("should handle EXTRACT_START", () => {
        const state = agentReducer(initialState, { type: 'EXTRACT_START' });
        expect(state.status).toBe('extracting');
        expect(state.logs[state.logs.length - 1]).toBe('Extraction started');
    });

    it("should handle ANALYZE_START", () => {
        const extractingState: AgentState = { ...initialState, status: 'extracting' };
        const state = agentReducer(extractingState, { type: 'ANALYZE_START' });
        expect(state.status).toBe('analyzing');
    });

    it("should handle ANALYZE_COMPLETE", () => {
        const analyzingState: AgentState = { ...initialState, status: 'analyzing' };
        const state = agentReducer(analyzingState, { type: 'ANALYZE_COMPLETE', payload: { driftScore: 0.5, anomalousIds: ['a1'] } });
        expect(state.status).toBe('idle');
        expect(state.driftScore).toBe(0.5);
        expect(state.anomalousIds).toEqual(['a1']);
    });

    it("should handle REVIEW_START", () => {
        const state = agentReducer(initialState, { type: 'REVIEW_START' });
        expect(state.status).toBe('reviewing');
    });

    it("should handle REVIEW_COMPLETE", () => {
        const state = agentReducer(initialState, { type: 'REVIEW_COMPLETE', payload: { script: "print(1)", executed: true } });
        expect(state.status).toBe('idle');
        expect(state.reviewDecision?.script).toBe("print(1)");
        expect(state.reviewDecision?.executed).toBe(true);
    });

    it("should handle ERROR", () => {
        const state = agentReducer(initialState, { type: 'ERROR', payload: { message: "Something went wrong" } });
        expect(state.status).toBe('error');
        expect(state.logs[state.logs.length - 1]).toContain("Something went wrong");
    });

    it("should handle RESET", () => {
        const errorState: AgentState = { ...initialState, status: 'error' };
        const state = agentReducer(errorState, { type: 'RESET' });
        expect(state).toEqual(initialState);
    });

    describe('Selection & Filter Actions', () => {
        it('should handle DATASET_FILTER_APPLY and CLEAR', () => {
            const stateWithFilter = agentReducer(initialState, { type: 'DATASET_FILTER_APPLY', payload: { filterString: 'test' } });
            expect(stateWithFilter.filterString).toBe('test');
            
            const stateCleared = agentReducer(stateWithFilter, { type: 'DATASET_FILTER_CLEAR' });
            expect(stateCleared.filterString).toBeNull();
        });

        it('should handle SELECTION_ADD, REMOVE and CLEAR', () => {
            let state = agentReducer(initialState, { type: 'SELECTION_ADD', payload: { sampleId: 's1' } });
            expect(state.selection).toEqual(['s1']);

            // Duplicate add shouldn't change array reference or content
            const stateDup = agentReducer(state, { type: 'SELECTION_ADD', payload: { sampleId: 's1' } });
            expect(stateDup).toBe(state);

            state = agentReducer(state, { type: 'SELECTION_ADD', payload: { sampleId: 's2' } });
            expect(state.selection).toEqual(['s1', 's2']);

            state = agentReducer(state, { type: 'SELECTION_REMOVE', payload: { sampleId: 's1' } });
            expect(state.selection).toEqual(['s2']);

            state = agentReducer(state, { type: 'SELECTION_CLEAR' });
            expect(state.selection).toEqual([]);
        });

        it('should validate invalid payload and state transitions and handle no-op actions', () => {
            expect(() => agentReducer(initialState, { type: 'INIT_PIPELINE', payload: { taskId: '' } })).toThrow(/InvalidPayloadException/);
            expect(() => agentReducer(initialState, { type: 'ANALYZE_START' })).toThrow(/StateTransitionException/);
            expect(() => agentReducer(initialState, { type: 'ANALYZE_COMPLETE', payload: { driftScore: 1.5, anomalousIds: [] } })).toThrow(/InvalidPayloadException/);

            const noopActions: ActionType[] = [
                { type: 'EXTRACT_PROGRESS', payload: { count: 1 } },
                { type: 'EXTRACT_COMPLETE' },
                { type: 'ANALYZE_PROGRESS', payload: { vramUsage: 50 } },
                { type: 'REVIEW_AST_CHECK', payload: { passed: true, violations: [] } },
                { type: 'UMAP_PROJECTION_START' },
                { type: 'UMAP_PROJECTION_COMPLETE', payload: { coordinates: [] } },
                { type: 'CLUSTER_DETECTED', payload: { clusterId: 'c1', centroid: [0] } },
                { type: 'VIEW_CHANGE', payload: { viewName: 'grid' } },
                { type: 'THEME_TOGGLE' },
                { type: 'LAYOUT_UPDATE', payload: { panelSizes: [50, 50] } },
                { type: 'MODEL_LOAD_START', payload: { modelName: 'clip' } },
                { type: 'MODEL_LOAD_COMPLETE' },
                { type: 'VRAM_WARNING', payload: { usagePercent: 95 } },
                { type: 'SOCKET_CONNECTING' },
                { type: 'SOCKET_CONNECTED' },
                { type: 'SOCKET_DISCONNECTED' },
                { type: 'SOCKET_ERROR', payload: { code: 1006 } },
                { type: 'SYNC_STATE_REQUEST' },
                { type: 'SYNC_STATE_RECEIVE', payload: { state: {} } },
                { type: 'PING' },
                { type: 'PONG' },
            ];
            for (const action of noopActions) {
                expect(agentReducer(initialState, action)).toBe(initialState);
            }
        });
    });
});
