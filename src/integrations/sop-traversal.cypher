MATCH (item:JiraWorkItem {ari: $id})-[:jira_work_item_links_jira_work_item_remote_link]->(link:JiraWorkItemRemoteLink) RETURN link
