// src/services/teamMeetingService.ts
// Service for the AI Employee Team Meeting API (served by our own server, see server/teamMeeting.mjs)

import { authHeaders } from './apiClient';

const API_BASE_URL = '/api/team-meeting';

export interface TeamMeetingRequest {
  question: string;
  userId: string;
  poll?: boolean;
}

export interface TeamMeetingResponse {
  executionId: string;
  status: 'running' | 'completed' | 'failed';
  result?: TeamMeetingResult;
  error?: string;
}

export interface TeamMeetingResult {
  question: string;
  userId: string;
  finalDecision: {
    decision: string;
    rationale: string;
    confidence_level: 'low' | 'medium' | 'high';
    key_insights: string[];
    action_items: ActionItem[];
    contingencies: string[];
  };
  teamResponses: EmployeeResponse[];
  boardResponses?: BoardResponse[];
  consensusResult: {
    needsBoard: boolean;
    consensusScore: number;
    rationale: string;
  };
}

export interface ActionItem {
  assignee: string;
  action: string;
  deadline: string;
  priority: 'low' | 'medium' | 'high';
}

export interface EmployeeResponse {
  employee_role: string;
  employee_name: string;
  response: string;
}

export interface BoardResponse {
  advisor_id: string;
  advisor_name: string;
  advisor_role: string;
  response: string;
}

export class TeamMeetingService {
  /** Results of meetings this tab already ran synchronously, keyed by execution id. */
  private completed = new Map<string, TeamMeetingResult>();

  /**
   * Start a new team meeting.
   * The server runs the whole meeting in this one request and returns the result, which is kept
   * here so pollForResult() can hand it back without another round trip (polls may reach another
   * server instance, which would not know the id).
   */
  async startMeeting(request: TeamMeetingRequest): Promise<string> {
    console.log('[TeamMeetingService] Starting team meeting');

    const response = await fetch(API_BASE_URL, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({
        question: request.question,
        poll: true, // synchronous: the server answers with the finished meeting
      }),
    });

    const data = await this.readJson(response);

    if (!response.ok) {
      console.error('[TeamMeetingService] API error:', response.status, data?.error);
      throw new Error(data?.error || `Failed to start team meeting: ${response.statusText}`);
    }

    if (!data?.executionId) {
      throw new Error('Server did not return an execution ID');
    }

    if (data.status === 'completed' && data.result) {
      this.completed.set(data.executionId, data.result as TeamMeetingResult);
    }

    console.log('[TeamMeetingService] Team meeting started:', data.executionId);
    return data.executionId;
  }

  /**
   * Get team meeting results.
   * Returns immediately for a meeting startMeeting() already finished; otherwise polls the server.
   */
  async pollForResult(executionArn: string, maxAttempts = 30): Promise<TeamMeetingResult> {
    const cached = this.completed.get(executionArn);
    if (cached) {
      this.completed.delete(executionArn);
      return cached;
    }

    console.log('[TeamMeetingService] Polling for results:', executionArn);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let data: TeamMeetingResponse | null = null;
      try {
        data = await this.fetchStatus(executionArn);
      } catch (error) {
        if (attempt === maxAttempts - 1) {
          throw error;
        }
        console.warn(`[TeamMeetingService] Polling error (attempt ${attempt + 1}):`, error);
        await this.sleep(2000);
        continue;
      }

      console.log(`[TeamMeetingService] Attempt ${attempt + 1}/${maxAttempts}: ${data.status}`);

      if (data.status === 'completed') {
        if (!data.result) {
          throw new Error('Execution succeeded but no output returned');
        }
        console.log('[TeamMeetingService] Team meeting complete');
        return data.result;
      }

      if (data.status === 'failed') {
        throw new Error(`Team meeting failed: ${data.error || 'Unknown error'}`);
      }

      await this.sleep(2000);
    }

    throw new Error('Polling timeout: Team meeting did not complete in time');
  }

  /**
   * Start a team meeting and wait for results
   * Convenience method that combines start + poll
   */
  async runMeeting(request: TeamMeetingRequest): Promise<TeamMeetingResult> {
    const executionId = await this.startMeeting(request);
    return await this.pollForResult(executionId);
  }

  /**
   * Get execution status without waiting
   * (statuses keep the old Step Functions names: RUNNING, SUCCEEDED, FAILED)
   */
  async getStatus(executionArn: string): Promise<{
    status: string;
    startDate?: Date;
    stopDate?: Date;
  }> {
    if (this.completed.has(executionArn)) {
      return { status: 'SUCCEEDED' };
    }
    const data: any = await this.fetchStatus(executionArn);
    const statusMap: Record<string, string> = {
      running: 'RUNNING',
      completed: 'SUCCEEDED',
      failed: 'FAILED',
    };
    return {
      status: statusMap[data.status] || 'UNKNOWN',
      startDate: data.startDate ? new Date(data.startDate) : undefined,
      stopDate: data.stopDate ? new Date(data.stopDate) : undefined,
    };
  }

  private async fetchStatus(executionId: string): Promise<TeamMeetingResponse> {
    const response = await fetch(`${API_BASE_URL}/${encodeURIComponent(executionId)}`, {
      method: 'GET',
      headers: await authHeaders(),
    });
    const data = await this.readJson(response);
    if (!response.ok) {
      throw new Error(data?.error || `Failed to get team meeting status: ${response.statusText}`);
    }
    return data as TeamMeetingResponse;
  }

  private async readJson(response: Response): Promise<any> {
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return { error: text.slice(0, 200) };
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

// Singleton instance
export const teamMeetingService = new TeamMeetingService();
