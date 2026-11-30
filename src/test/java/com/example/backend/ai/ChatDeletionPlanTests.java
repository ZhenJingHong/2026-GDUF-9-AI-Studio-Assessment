package com.example.backend.ai;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

import java.math.BigDecimal;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class ChatDeletionPlanTests {
    private DeleteFilter filter(String id) {
        return new DeleteFilter(true, id, null, null, null, null, null, null, false);
    }

    @Test
    void deletionNeverBecomesARecordAndClarificationDoesNotMergeDraft() {
        BillDraft draft = new BillDraft(new BigDecimal("195"), "餐饮", null, "2026-11-29 00:00:00", null, null);
        ChatPlan.Pending pending = new ChatPlan.Pending(ChatPlan.Source.TEXT, draft, null);
        ChatPlan result = ChatPlan.validate(new ChatPlan(ChatPlan.Kind.DELETE, null, draft, null, pending, filter("195")), pending);
        assertEquals(ChatPlan.Kind.DELETE, result.kind());
        assertNull(result.draft());
        assertNull(result.pending());
        result = ChatPlan.validate(new ChatPlan(ChatPlan.Kind.CLARIFY, null, draft, null, pending, filter(null)), pending);
        assertEquals(ChatPlan.Kind.CLARIFY, result.kind());
        assertTrue(result.message().contains("编号"));
        assertNull(result.draft());
        result = ChatPlan.validate(new ChatPlan(ChatPlan.Kind.CLARIFY, "想查看、修改还是删除？", null, null, null), null);
        assertNull(result.pending());
        assertNull(result.deletion());
    }

    @Test
    void idsNeedUserEvidenceAndConditionsAreStrict() {
        assertEquals("196", DeleteFilter.validate(filter("196"), "不是195，是196", null).billId());
        assertThrows(IllegalArgumentException.class, () -> DeleteFilter.validate(filter("195"), "195元那笔", null));
        assertThrows(IllegalArgumentException.class, () -> DeleteFilter.clean(filter("9223372036854775808")));
        assertThrows(IllegalArgumentException.class, () -> DeleteFilter.clean(
                new DeleteFilter(true, null, new BigDecimal("1.001"), null, null, null, null, null, false)));
        assertThrows(RuntimeException.class, () -> DeleteFilter.clean(
                new DeleteFilter(true, null, null, "2026-02-30", null, null, null, null, false)));
        assertEquals("195", DeleteFilter.explicitId("删除195号账单"));
        assertNull(DeleteFilter.explicitId("195元那笔删除"));
    }

    @Test
    void oldRequestsAndNewContextDeserializeAndControllerSanitizes() {
        JsonMapper mapper = JsonMapper.builder().build();
        ChatPlan.Request old = mapper.readValue("{\"text\":\"午饭25元\"}", ChatPlan.Request.class);
        assertNull(old.deleteContext());
        DeleteFilter.Request legacy = mapper.readValue("{\"text\":\"删除编号195\"}", DeleteFilter.Request.class);
        assertNull(legacy.history());

        AiClient client = mock(AiClient.class);
        AiController controller = new AiController(client, mock(ChatRecords.class));
        when(client.planChat(any())).thenReturn(new ChatPlan(ChatPlan.Kind.DELETE, null, null, null, null, filter("195")));
        var response = controller.planChat(mapper.readValue(
                "{\"text\":\"195这个账单\",\"deleteContext\":{\"operation\":\"DELETE\",\"filter\":{\"deleteRequested\":true}}}",
                ChatPlan.Request.class));
        assertEquals(200, response.getStatusCode().value());
        verify(client).planChat(argThat(request -> request.deleteContext() != null && request.history().isEmpty()));
        when(client.planBillDeletion(any())).thenReturn(filter("195"));
        assertEquals(200, controller.deleteFilter(legacy).getStatusCode().value());
    }

    @Test
    void refusedPlanCannotCarryExecutableDeletion() {
        var result = ChatPlan.validate(new ChatPlan(ChatPlan.Kind.REFUSE, "删除吧", null, null, null, filter("195")), null);
        assertNull(result.deletion());
        assertEquals(ChatPlan.Kind.REFUSE, result.kind());
    }
}
